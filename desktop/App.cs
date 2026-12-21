using System;
using System.IO;
using System.Windows.Forms;
using System.Diagnostics;
using System.Drawing;
using System.Threading;
using System.Threading.Tasks;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Net;
using Microsoft.Web.WebView2.WinForms;
using Microsoft.Web.WebView2.Core;

sealed class Workbench : Form {
    readonly string folder = AppDomain.CurrentDomain.BaseDirectory;
    readonly Label status = new Label { Dock=DockStyle.Fill, TextAlign=ContentAlignment.MiddleCenter, Text="NovelHarness   ·   正在打开书库…" };
    readonly WebView2 view = new WebView2 { Dock=DockStyle.Fill, Visible=false };
    readonly Process engine = new Process();
    readonly TaskCompletionSource<string> startup=new TaskCompletionSource<string>();
    TaskCompletionSource<string> stopping;
    string origin,proof;
    readonly string portFile = Path.GetFullPath(Path.Combine(AppDomain.CurrentDomain.BaseDirectory,@"..\host.port"));
    readonly bool attached;
    readonly Button reconnect = new Button { Dock=DockStyle.Bottom, Height=48, Text="重新连接", Visible=false, FlatStyle=FlatStyle.Flat };
    bool closing,finished;
    readonly NotifyIcon tray=new NotifyIcon();
    readonly EventWaitHandle signal;
    RegisteredWaitHandle listener;
    public Workbench(EventWaitHandle instanceSignal){
        signal=instanceSignal;
        attached=File.Exists(portFile);
        reconnect.Click+=async (s,e)=>await Connect();
        Controls.Add(reconnect);
        Text="NovelHarness"; Width=1260;Height=840; MinimumSize=new Size(780,540);
        StartPosition=FormStartPosition.CenterScreen;
        BackColor=Color.FromArgb(17,19,22); ForeColor=Color.WhiteSmoke;
        Icon=Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        Controls.Add(status); Controls.Add(view);
        Shown+=Start;
        FormClosing+=Shutdown;
        tray.Icon=Icon;tray.Text=Text;
        var menu=new ContextMenuStrip();
        menu.Items.Add("打开工作台",null,(s,e)=>Restore());
        menu.Items.Add(attached?"关闭桌面窗口":"退出并停止服务",null,(s,e)=>Close());
        tray.ContextMenuStrip=menu;
        tray.DoubleClick+=(s,e)=>Restore();
        FormClosed+=(s,e)=>{listener.Unregister(null);tray.Dispose();view.Dispose();engine.Dispose();};
    }
    void Restore(){Show();WindowState=FormWindowState.Normal;Activate();}
    async void Start(object s,EventArgs args){
        listener=ThreadPool.RegisterWaitForSingleObject(signal,(x,t)=>BeginInvoke(new Action(Restore)),null,-1,false);
        if(attached){
            try{
                int port;
                if(!Int32.TryParse(File.ReadAllText(portFile).Trim(),out port)||port<1024||port>65535)
                    throw new InvalidDataException();
                origin="http://127.0.0.1:"+port;
                var env=await CoreWebView2Environment.CreateAsync(null,Path.GetFullPath(Path.Combine(folder,@"..\webview-host-"+port)));
                if(IsDisposed)return;
                await view.EnsureCoreWebView2Async(env);
                ConfigureView();
                await Connect();
            }catch(Exception){if(!IsDisposed)status.Text="无法打开桌面窗口，请检查 host.port 与 WebView2 运行时。";}
            return;
        }
        try {
            var bytes=new byte[32];
            using(var rng=RandomNumberGenerator.Create())rng.GetBytes(bytes);
            proof=BitConverter.ToString(bytes).Replace("-","").ToLowerInvariant();
            var info=new ProcessStartInfo(Path.Combine(folder,"node.exe"),"--max-old-space-size=160 desktop/main.mjs");
            info.WorkingDirectory=folder;info.UseShellExecute=false;info.CreateNoWindow=true;
            info.RedirectStandardInput=true;info.RedirectStandardOutput=true;info.RedirectStandardError=true;
            info.EnvironmentVariables.Remove("NODE_OPTIONS");info.EnvironmentVariables.Remove("NODE_PATH");
            info.EnvironmentVariables["NODE_COMPILE_CACHE"]=Path.Combine(folder,"compiled");
            engine.StartInfo=info;engine.EnableRaisingEvents=true;
            engine.OutputDataReceived+=(p,e)=>{
                if(e.Data==null)return;
                if(e.Data.StartsWith("ready "))startup.TrySetResult(e.Data.Substring(6));
                if(e.Data=="busy"&&stopping!=null)stopping.TrySetResult("busy");
            };
            engine.Exited+=(p,e)=>{
                startup.TrySetResult(null);
                if(stopping!=null)stopping.TrySetResult("done");
                if(!closing&&!IsDisposed)BeginInvoke(new Action(()=>{view.Visible=false;status.Text="服务已停止，请重新打开 NovelHarness。";status.Show();}));
            };
            engine.Start();engine.BeginOutputReadLine();engine.BeginErrorReadLine();
            engine.StandardInput.WriteLine(proof);
            var browser=CoreWebView2Environment.CreateAsync(null,Path.GetFullPath(Path.Combine(folder,@"..\webview")));
            if(await Task.WhenAny(startup.Task,Task.Delay(25000))!=startup.Task)throw new Exception();
            origin=await startup.Task;
            if(origin==null||!origin.StartsWith("http://127.0.0.1:"))throw new Exception();
            await view.EnsureCoreWebView2Async(await browser);
            ConfigureView();
            NavigateHome();
        }catch(Exception ex){status.Text="无法启动工作台，请检查数据目录是否被占用，以及 Microsoft Edge WebView2 是否已安装。\n"+ex.GetType().Name;}
    }
    void NavigateHome(){view.CoreWebView2.Navigate(origin+"/");}
    async Task Connect(){
        reconnect.Hide();
        status.Text="正在连接本机书库…";
        try{
            var request=WebRequest.CreateHttp(origin+"/api/health");
            request.AllowAutoRedirect=false;
            request.Proxy=null;
            request.Timeout=5000;
            using(var timer=new CancellationTokenSource(5000))
            using(timer.Token.Register(request.Abort))
            using(var response=(HttpWebResponse)await request.GetResponseAsync()){
                if(response.StatusCode!=HttpStatusCode.OK||response.Headers["x-novel-host-runtime"]!="official-v1")
                    throw new InvalidDataException();
            }
            if(!IsDisposed)NavigateHome();
        }catch(Exception){
            if(IsDisposed)return;
            status.Text="未连接到本机正式站，原书库未更改。\n请确认服务已启动后重试。";
            reconnect.Show();
        }
    }
    void ConfigureView(){
            var web=view.CoreWebView2;
            web.Settings.AreDevToolsEnabled=false;
            web.Settings.IsWebMessageEnabled=false;
            web.Settings.AreHostObjectsAllowed=false;
            web.Settings.IsPasswordAutosaveEnabled=false;
            web.Settings.IsGeneralAutofillEnabled=false;
            web.Settings.IsStatusBarEnabled=false;
            web.NavigationStarting+=(p,e)=>{if(!e.Uri.StartsWith(origin+"/",StringComparison.Ordinal))e.Cancel=true;};
            web.NewWindowRequested+=(p,e)=>{e.Handled=true;};
            web.PermissionRequested+=(p,e)=>{if(e.PermissionKind!=CoreWebView2PermissionKind.ClipboardRead)e.State=CoreWebView2PermissionState.Deny;};
            if(!attached){
                web.AddWebResourceRequestedFilter(origin+"/_account/setup",CoreWebView2WebResourceContext.All);
                web.WebResourceRequested+=(p,e)=>{
                    if(e.Request.Uri==origin+"/_account/setup"&&e.Request.Method=="POST")e.Request.Headers.SetHeader("X-NH-Desktop",proof);
                };
            }
            web.NavigationCompleted+=(p,e)=>{
                if(e.IsSuccess){
                    reconnect.Hide();status.Hide();view.Show();view.Focus();
                }else if(e.WebErrorStatus!=CoreWebView2WebErrorStatus.OperationCanceled){
                    view.Hide();status.Show();status.Text="页面暂不可用，请检查工作台服务。";
                    reconnect.Visible=attached;
                }
            };
            tray.Visible=true;
    }
    async void Shutdown(object sender, FormClosingEventArgs e){
        if(attached||finished)return;
        try{if(engine.HasExited)return;}catch(InvalidOperationException){return;}
        e.Cancel=true;if(closing)return;closing=true;
        stopping=new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
        try{
            engine.StandardInput.WriteLine("stop");
            var done=await Task.WhenAny(stopping.Task,Task.Delay(15000));
            if(done==stopping.Task&&await stopping.Task=="busy"){
                closing=false;Hide();
                tray.ShowBalloonTip(3000,Text,"仍有任务在运行，工作台已保留在托盘。",ToolTipIcon.Info);return;
            }
            if(!engine.HasExited){closing=false;return;}
        }catch(IOException){}
        finished=true;Close();
    }
    static void Cert(string address,string file){
        using(var rsa=new RSACng(2048)){
            var request=new CertificateRequest("CN=NovelHarness",rsa,HashAlgorithmName.SHA256,RSASignaturePadding.Pkcs1);
            byte[] ip=IPAddress.Parse(address).GetAddressBytes();
            request.CertificateExtensions.Add(new X509Extension("2.5.29.17",new byte[]{48,6,135,4,ip[0],ip[1],ip[2],ip[3]},false));
            request.CertificateExtensions.Add(new X509BasicConstraintsExtension(false,false,0,true));
            using(var cert=request.CreateSelfSigned(DateTimeOffset.Now.AddDays(-1),DateTimeOffset.Now.AddDays(360)))
            using(var stream=new FileStream(file,FileMode.CreateNew,FileAccess.Write)){
                byte[] bytes=cert.Export(X509ContentType.Pfx,"");stream.Write(bytes,0,bytes.Length);
            }
        }
    }
    [STAThread] static void Main(string[] args){
        if(args.Length==3&&args[0]=="--certificate"){Cert(args[1],args[2]);return;}
        bool first;
        using(var mutex=new Mutex(true,@"Local\NovelHarness.Workbench",out first))
        using(var signal=new EventWaitHandle(false,EventResetMode.AutoReset,@"Local\NovelHarness.Activate")){
            if(!first){signal.Set();return;}
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new Workbench(signal));
        }
    }
}
