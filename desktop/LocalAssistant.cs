using System;
using System.Diagnostics;
using System.IO;
using System.Windows.Automation.Text;
using System.Threading;
using System.Windows.Automation;
using A=System.Windows.Automation.AutomationElement;
class LocalAssistant {
 [System.Runtime.InteropServices.DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
 static string last="";
 static void Report(string msg){
  if(last==msg)return;
  last=msg;
  File.WriteAllText(Path.Combine(AppDomain.CurrentDomain.BaseDirectory,"assistant.status"),DateTime.Now+" "+msg);
 }
 static A Find(A root, AutomationProperty prop, object value){
  return root.FindFirst(TreeScope.Descendants,new PropertyCondition(prop,value));
 }
 static ValuePattern Pattern(A a){
  object p;
  return a!=null && a.TryGetCurrentPattern(ValuePattern.Pattern,out p)?(ValuePattern)p:null;
 }
 static bool handled;
 static string activePage="";
 static DateTime nextCheck, lastForeground, lastRecovery;
 static readonly string monitorFile=Path.Combine(AppDomain.CurrentDomain.BaseDirectory,"monitor.path");
 static string monitor="";
 static DateTime Recovery(){
  try{
   if(monitor=="" || !File.Exists(monitor))return DateTime.MinValue;
   var stamp=File.GetLastWriteTimeUtc(monitor);
   if(stamp<=lastRecovery)return lastRecovery;
   using(var file=new FileStream(monitor,FileMode.Open,FileAccess.Read,FileShare.ReadWrite)){
    file.Seek(Math.Max(0,file.Length-512),SeekOrigin.Begin);
    using(var reader=new StreamReader(file)){
     if(reader.ReadToEnd().TrimEnd().EndsWith("本机与公网在线"))return stamp;
    }
   }
  }catch(IOException){}
  return lastRecovery;
 }
 static void Tick(Process proc){
  if(proc.MainWindowHandle==IntPtr.Zero || proc.MainWindowHandle!=GetForegroundWindow() || proc.MainWindowTitle!="Gemini")return;
  if(!proc.MainModule.FileName.StartsWith(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),@"google\Gemini\app-"),StringComparison.OrdinalIgnoreCase))return;
  var root=A.FromHandle(proc.MainWindowHandle);
  var doc=Find(root,A.ControlTypeProperty,ControlType.Document);
  var url=Pattern(doc);
  if(url==null){Report("document unavailable");return;}
  var page=url.Current.Value;
  var route=System.Text.RegularExpressions.Regex.Match(page,@"^https://gemini\.google\.com/(u/[0-9]+/)?app(?:/([a-zA-Z0-9_-]+))?/?(\?.*)?$");
  if(!route.Success){activePage="";return;}
  bool existing=route.Groups[2].Success;
  var now=DateTime.UtcNow;
  var recovery=Recovery();
  if(activePage!=page || now-lastForeground>TimeSpan.FromMinutes(15) || recovery>lastRecovery || now>=nextCheck){
   activePage=page;
   lastRecovery=recovery;
   handled=false;
   nextCheck=now.AddMinutes(30);
  }
  lastForeground=now;
  if(handled)return;
  var edit=Find(doc,A.NameProperty,"为 Gemini 输入提示");
  var field=Pattern(edit);
  if(field==null || field.Current.IsReadOnly){Report("composer unavailable");return;}
  if(edit.Current.IsOffscreen){Report("hidden");return;}
  var v=field.Current.Value.Trim();
  if(v.Contains("Windows Local Agent")){Report("selected");handled=true;return;}
  if(v!="" && v!="问问 Gemini" && !v.StartsWith("输入 @ 可使用")){Report("draft preserved");return;}
  if(Find(doc,A.NameProperty,"停止回答")!=null)return;
  if(Find(doc,A.NameProperty,"发送")!=null)return;
  // Do not take focus away from history search, dialogs or an active edit.
  var focus=A.FocusedElement;
  if(focus==null)return;
  if(focus.Current.ControlType==ControlType.Edit && !A.Equals(edit,focus))return;
  if(Find(doc,A.ControlTypeProperty,ControlType.Menu)!=null)return;
  if(existing && !edit.Current.HasKeyboardFocus && focus.Current.ControlType!=ControlType.Document && focus.Current.ControlType!=ControlType.Hyperlink)return;
  if(page!=url.Current.Value)return;
  if(proc.MainWindowHandle!=GetForegroundWindow())return;
  if(!edit.Current.HasKeyboardFocus)edit.SetFocus();
  if(field.Current.Value.Trim()!=v)return;
  handled=true;
  for(int attempt=0;attempt<2;attempt++){
  foreach(string prefix in new[]{"@","@W","@Wi","@Win"}){
  if(page!=url.Current.Value){Report("navigation");return;}
  if(proc.MainWindowHandle!=GetForegroundWindow()){Report("background");return;}
  if(field.Current.Value.Trim()!=v){Report("edit changed "+field.Current.Value.Trim().Length);return;}
  string before=v;
  field.SetValue(prefix);
  v=prefix;
  Thread.Sleep(300);
  // Chromium may still expose the previous placeholder while rendering a long chat.
  for(int delay=0;delay<24 && field.Current.Value.Trim()==before;delay++)Thread.Sleep(100);
  if(page!=url.Current.Value){Report("navigation");return;}
  if(proc.MainWindowHandle!=GetForegroundWindow()){Report("background");return;}
  if(field.Current.Value.Trim()!=v){Report("edit changed "+field.Current.Value.Trim().Length);return;}
  var range=((TextPattern)edit.GetCurrentPattern(TextPattern.Pattern)).DocumentRange;
  range.MoveEndpointByRange(TextPatternRangeEndpoint.Start,range,TextPatternRangeEndpoint.End);
  range.Select();Report("step "+prefix.Length);
  Thread.Sleep(120);
  }
  for(int i=0;i<24;i++){
   Thread.Sleep(150);
   if(page!=url.Current.Value || proc.MainWindowHandle!=GetForegroundWindow() || field.Current.Value.Trim()!="@Win"){Report("value changed");return;}
   var item=doc.FindFirst(TreeScope.Descendants,new AndCondition(
    new PropertyCondition(A.ControlTypeProperty,ControlType.MenuItem),
    new PropertyCondition(A.NameProperty,"Windows Local Agent")));
   if(item==null || item.Current.IsOffscreen || !item.Current.AutomationId.StartsWith("at-mentions-"))continue;
   if(proc.MainWindowHandle!=GetForegroundWindow() || page!=url.Current.Value || field.Current.Value.Trim()!="@Win")return;
   ((InvokePattern)item.GetCurrentPattern(InvokePattern.Pattern)).Invoke();
   for(int poll=0;poll<12;poll++){
    Thread.Sleep(150);
    if(page!=url.Current.Value || proc.MainWindowHandle!=GetForegroundWindow())return;
    var actual=field.Current.Value.Trim();
    if(actual.Contains("Windows Local Agent")){Report("selected");return;}
    if(actual!="@Win"){Report("edit changed");return;}
   }
   break;
  }
  }
  Report("menu unavailable");
 }
 [MTAThread] static void Main(){
  bool first;
  using(var mutex=new Mutex(true,"GeminiLocalComposer",out first)){
   if(!first)return;
   if(File.Exists(monitorFile))monitor=File.ReadAllText(monitorFile).Trim();
   Report("ready");
   while(true){
    foreach(var proc in Process.GetProcessesByName("Gemini"))using(proc){
     try{Tick(proc);}catch(Exception ex){Report(ex.GetType().Name);}
    }
    Thread.Sleep(550);
   }
  }
 }
}
