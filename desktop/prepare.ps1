param([Parameter(Mandatory)][string]$Build)
$ErrorActionPreference='Stop'
$sdk=Join-Path ([IO.Path]::GetFullPath($Build)) 'sdk'
New-Item -Path $sdk -ItemType Directory | Out-Null
function Get-NovelBuildFile([string]$Url,[string]$Name){
 Invoke-WebRequest -UseBasicParsing -Uri $Url -OutFile (Join-Path $sdk $Name)
}
Get-NovelBuildFile 'https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/1.0.4402.50/microsoft.web.webview2.1.0.4402.50.nupkg' 'webview.zip'
Get-NovelBuildFile 'https://github.com/electron-userland/electron-builder-binaries/releases/download/nsis-3.0.4.1/nsis-3.0.4.1.7z' 'nsis.7z'
Get-NovelBuildFile 'https://go.microsoft.com/fwlink/p/?LinkId=2124703' 'MicrosoftEdgeWebview2Setup.exe'
Get-NovelBuildFile ('https://raw.githubusercontent.com/nodejs/node/'+(node -v)+'/LICENSE') 'Node-LICENSE.txt'
Get-NovelBuildFile 'https://raw.githubusercontent.com/cloudflare/cloudflared/master/LICENSE' 'cloudflared-LICENSE.txt'
if((Get-FileHash "$sdk\webview.zip").Hash -ne 'CE932A5FC2E49A050839434EEC3D31F8FF0B7CB8E2FFCC79CB541B256F4B1F2B'){throw 'WebView2 SDK'}
if((Get-FileHash "$sdk\nsis.7z" -Algorithm SHA512).Hash -ne [BitConverter]::ToString([Convert]::FromBase64String('VKMiizYdmNdJOWpRGz4trl4lD++BvYP2irAXpMilheUP0pc93iKlWAoP843Vlraj8YG19CVn0j+dCo/hURz9+Q==')).Replace('-','')){throw 'NSIS'}
Expand-Archive -LiteralPath "$sdk\webview.zip" -DestinationPath "$sdk\webview"
New-Item -Path "$sdk\nsis" -ItemType Directory | Out-Null
tar.exe -xf "$sdk\nsis.7z" -C "$sdk\nsis"
if($LASTEXITCODE){throw 'Cannot extract NSIS'}
