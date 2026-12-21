param([Parameter(Mandatory)][string]$Build,[Parameter(Mandatory)][string]$Connector)
$ErrorActionPreference='Stop'
Set-Location -LiteralPath "$PSScriptRoot\.."
$Build=[IO.Path]::GetFullPath($Build)
$runtime=Resolve-Path 'data\anonymous-runtime'
$bin="$Build\bin"
if(Test-Path -LiteralPath $bin){throw 'Use a fresh build folder. Never package a previously run installation.'}
$sdk="$Build\sdk"
$lib="$sdk\webview\lib\net462"
if((Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory/1MB -lt 3){throw 'Not enough RAM'}
if((Get-FileHash "$sdk\webview.zip").Hash -ne 'CE932A5FC2E49A050839434EEC3D31F8FF0B7CB8E2FFCC79CB541B256F4B1F2B'){throw 'WebView2 SDK'}
if((Get-FileHash "$sdk\nsis.7z" -Algorithm SHA512).Hash -ne [BitConverter]::ToString([Convert]::FromBase64String('VKMiizYdmNdJOWpRGz4trl4lD++BvYP2irAXpMilheUP0pc93iKlWAoP843Vlraj8YG19CVn0j+dCo/hURz9+Q==')).Replace('-','')){throw 'NSIS'}
foreach($file in @($Connector,"$sdk\MicrosoftEdgeWebview2Setup.exe","$lib\Microsoft.Web.WebView2.Core.dll","$lib\Microsoft.Web.WebView2.WinForms.dll","$sdk\webview\runtimes\win-x64\native\WebView2Loader.dll",(Get-Command node.exe).Source)){
 if((Get-AuthenticodeSignature $file).Status -ne 'Valid'){throw "Invalid signature $file"}
}
New-Item -Path "$bin\desktop","$bin\data\official-validation\integration","$bin\cloud\official\node_modules\novel-harness-bridge" -ItemType Directory -Force|Out-Null
Copy-Item -LiteralPath "$lib\Microsoft.Web.WebView2.Core.dll","$lib\Microsoft.Web.WebView2.WinForms.dll","$sdk\webview\runtimes\win-x64\native\WebView2Loader.dll","$sdk\Node-LICENSE.txt","$sdk\cloudflared-LICENSE.txt" -Destination $bin
Copy-Item -LiteralPath "$sdk\webview\LICENSE.txt" -Destination "$bin\WebView2-LICENSE.txt"
Copy-Item -LiteralPath "$sdk\webview\NOTICE.txt" -Destination "$bin\WebView2-NOTICE.txt"
Copy-Item -LiteralPath $Connector -Destination "$bin\cloudflared.exe"
Copy-Item -LiteralPath (Get-Command node.exe).Source -Destination $bin
Copy-Item -LiteralPath desktop\main.mjs,desktop\accounts.mjs,desktop\network.mjs,desktop\login.html -Destination "$bin\desktop"
Copy-Item "$runtime\data\official-validation\integration\client-plugin\*" "$bin\cloud\official\node_modules\novel-harness-bridge"
$meta=Get-Content -LiteralPath "$runtime\data\official-validation\integration\baseline.json" -Raw|ConvertFrom-Json
$meta.sourceReleaseDirectory='.'
[IO.File]::WriteAllText("$bin\data\official-validation\integration\baseline.json",($meta|ConvertTo-Json -Depth 16))
Add-Type -AssemblyName System.Drawing
$image=New-Object Drawing.Bitmap 64,64
$g=[Drawing.Graphics]::FromImage($image)
$g.SmoothingMode='AntiAlias'
$g.FillEllipse([Drawing.Brushes]::LightSkyBlue,1,1,62,62)
$pen=New-Object Drawing.Pen ([Drawing.Color]::FromArgb(16,33,55)),3
foreach($x in @(14,50)){
 $g.DrawLine($pen,32,22,$x,18)
 $g.DrawLine($pen,$x,18,$x,43)
 $g.DrawLine($pen,$x,43,32,47)
}
$g.DrawLine($pen,32,22,32,47)
$icon=[Drawing.Icon]::FromHandle($image.GetHicon())
$stream=[IO.File]::Create("$bin\NovelHarness.ico")
$icon.Save($stream)
$stream.Dispose()
$icon.Dispose()
$pen.Dispose()
$g.Dispose()
$image.Dispose()
& "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /platform:x64 /target:winexe /optimize+ /codepage:65001 "/win32icon:$bin\NovelHarness.ico" "/out:$bin\NovelHarness.exe" "/reference:$lib\Microsoft.Web.WebView2.Core.dll" "/reference:$lib\Microsoft.Web.WebView2.WinForms.dll" /reference:System.Windows.Forms.dll /reference:System.Drawing.dll desktop\App.cs
if($LASTEXITCODE){throw 'C# compile failed'}
 node desktop/portable.mjs
 if($LASTEXITCODE){throw 'Portable runtime preparation failed'}
 tar.exe -czf "$Build\runtime.tar.gz" --exclude '*.map' --exclude '*.d.ts' --exclude 'node_modules/.bin' --exclude 'cloud/official/node_modules/novel-harness-bridge' --exclude '.cache' --exclude '*.test.mjs' --exclude '.bin' --exclude '*.pdb' -C "$runtime" .anonymous-host.json cloud/official/novel cloud/official/node_modules cloud/official/package.json cloud/host cloud/scripts/private-directory.mjs cloud/scripts/prepare-pre-step-compat.mjs cloud/shared cloud/selfhost cloud/worker data/official-validation/integration/baseline data/official-validation/integration/vfs.mjs LICENSE THIRD_PARTY_NOTICES.md -C "$PWD" node_modules/better-sqlite3/lib node_modules/better-sqlite3/build/Release/better_sqlite3.node node_modules/better-sqlite3/package.json node_modules/better-sqlite3/LICENSE node_modules/bindings node_modules/file-uri-to-path
 if($LASTEXITCODE){throw 'archive'}
[IO.File]::WriteAllText("$Build\Setup.nsi",[IO.File]::ReadAllText((Resolve-Path desktop\Setup.nsi)),[Text.UTF8Encoding]::new($true))
& "$sdk\nsis\makensis.exe" /V2 "$Build\Setup.nsi"
if($LASTEXITCODE){throw 'installer'}
Get-Item "$Build\NovelHarness-Setup-x64.exe" |Select-Object Name,Length
