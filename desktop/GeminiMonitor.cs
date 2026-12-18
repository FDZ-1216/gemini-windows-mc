using System;
using System.IO;
using System.Net;
using System.Management;
using System.Diagnostics;
using System.Threading;
using System.Drawing;
using System.Windows.Forms;
using System.Web.Script.Serialization;
using System.Collections.Generic;
using Microsoft.Win32;

class GeminiMonitor {
 static string root=Directory.GetParent(AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\')).FullName;
 static string PathOf(string file){return Path.Combine(root,file);}
 static string node,local,remote,name;
 static NotifyIcon tray;
 static readonly AutoResetEvent wake=new AutoResetEvent(false);
 static volatile bool closing;
 static Dictionary<string,object> Json(string s){
  return new JavaScriptSerializer().Deserialize<Dictionary<string,object>>(s);
 }
 static bool Healthy(string url,bool external){
  try{
   var req=(HttpWebRequest)WebRequest.Create(url+"?check="+Guid.NewGuid().ToString("N"));
   req.Timeout=req.ReadWriteTimeout=external?9000:2500;
   req.AllowAutoRedirect=false;
   if(!external)req.Proxy=null;
   using(var res=req.GetResponse())
   using(var reader=new StreamReader(res.GetResponseStream())){
    var body=Json(reader.ReadToEnd());
    return (string)body["status"]=="ok" && (string)body["server"]==name;
   }
  }catch{return false;}
 }
 static Process FindNode(string file){
  string script=PathOf(file);
  using(var query=new ManagementObjectSearcher("SELECT ProcessId,CommandLine FROM Win32_Process WHERE Name='node.exe'"))
  using(var results=query.Get()){
   foreach(ManagementObject p in results){
    string line=p["CommandLine"] as string;
    if(line==null)continue;
    string args=line.TrimStart();
    int split=args.StartsWith("\"")?args.IndexOf('"',1):args.IndexOf(' ');
    if(split<0)continue;
    args=args.Substring(split+1).TrimStart();
    if(args.Equals(script,StringComparison.OrdinalIgnoreCase) || args.StartsWith("\""+script+"\"",StringComparison.OrdinalIgnoreCase) || args.StartsWith(script+" ",StringComparison.OrdinalIgnoreCase))
      return Process.GetProcessById(Convert.ToInt32(p["ProcessId"]));
   }
  }
  return null;
 }
 static DateTime nextStart, nextPublic, nextRecovery;
 static int failed;
 static bool online;
 static bool Paused(){return closing || File.Exists(PathOf("logs/service.stopped"));}
 static void Check(){
  if(Paused()){Show("已停止",Color.Gray);return;}
  using(var wd=FindNode("watchdog.mjs"))
  using(var server=FindNode("server.mjs")){
   if(wd==null && DateTime.UtcNow>=nextStart && !Paused()){
    nextStart=DateTime.UtcNow.AddSeconds(20);
    string args="\""+PathOf("watchdog.mjs")+"\""+(server==null?"":" "+server.Id);
    using(var child=Process.Start(new ProcessStartInfo(node,args){WorkingDirectory=root,UseShellExecute=false,CreateNoWindow=true})){}
    nextPublic=DateTime.MinValue;
   }
   if(!Healthy(local,false)){
    online=false;
    nextPublic=DateTime.MinValue;
    Show("本机服务恢复中",Color.OrangeRed);
    // Only restart a repeatedly unresponsive instance belonging to this installation.
    if(++failed>=5 && server!=null && !Paused() && DateTime.UtcNow>=nextRecovery){
     using(var same=FindNode("server.mjs")){
      if(same!=null && same.Id==server.Id && !server.HasExited && !Paused()){
       nextRecovery=DateTime.UtcNow.AddMinutes(5);
       server.Kill();
      }
     }
     failed=0;
    }
    return;
   }
   failed=0;
  }
  if(String.IsNullOrEmpty(remote)){Show("仅本机",Color.SkyBlue);return;}
  if(DateTime.UtcNow>=nextPublic){
   online=Healthy(remote,true);
   nextPublic=DateTime.UtcNow.AddSeconds(online?60:15);
  }
  Show(online?"本机与公网在线":"本机在线，公网重试中",online?Color.LimeGreen:Color.Orange);
 }
 static string previous;
 static void Show(string text,Color color){
  if(text==previous || closing)return;
  Icon icon;
  using(var b=new Bitmap(16,16))
  using(var g=Graphics.FromImage(b))
  using(var brush=new SolidBrush(color)){
   g.SmoothingMode=System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
   g.FillEllipse(brush,1,1,14,14);
   var h=b.GetHicon();
   try{icon=(Icon)Icon.FromHandle(h).Clone();}finally{DestroyIcon(h);}
  }
  var old=tray.Icon;
  tray.Icon=icon;
  if(old!=null)old.Dispose();
  tray.Text="Gemini 本机助手 · "+text;
  previous=text;
  try{File.AppendAllText(PathOf("logs/monitor.log"),DateTime.Now.ToString("s")+" "+text+Environment.NewLine);}catch(IOException){}
 }
 [System.Runtime.InteropServices.DllImport("user32.dll")] static extern bool DestroyIcon(IntPtr handle);
 static void MonitorLoop(){
  while(!closing){
   try{Check();}catch(Exception e){Show("检查异常 "+e.GetType().Name,Color.Red);}
   if(wake.WaitOne(12000))nextPublic=DateTime.MinValue;
  }
 }
 [STAThread] static void Main(string[] args){
  bool first;
  using(var mutex=new Mutex(true,"GeminiWindowsMcpMonitor",out first)){
   if(!first || args.Length!=1)return;
   node=args[0];
   var config=Json(File.ReadAllText(PathOf("config.json")));
   name=(string)config["serverName"];
   local="http://127.0.0.1:"+config["port"]+"/health";
   var address=config.ContainsKey("publicBaseUrl")?config["publicBaseUrl"] as string:null;
   if(!String.IsNullOrEmpty(address) && address.StartsWith("https://"))remote=address.TrimEnd('/')+"/health";
   ServicePointManager.SecurityProtocol=SecurityProtocolType.Tls12;
   tray=new NotifyIcon();
   var menu=new ContextMenu();
   menu.MenuItems.Add("立即检查连接",delegate{wake.Set();});
   menu.MenuItems.Add("打开本机控制台",delegate{Process.Start(local.Replace("/health","/local-admin"));});
   menu.MenuItems.Add("退出监控（保留服务）",delegate{closing=true;wake.Set();Application.Exit();});
   tray.ContextMenu=menu;
   Show("检测中",Color.SkyBlue);
   tray.Visible=true;
   SystemEvents.PowerModeChanged+=(s,e)=>{if(e.Mode==PowerModes.Resume)wake.Set();};
   System.Net.NetworkInformation.NetworkChange.NetworkAddressChanged+=delegate{wake.Set();};
   new Thread(MonitorLoop){IsBackground=true}.Start();
   Application.Run();
   tray.Dispose();
  }
 }
}
