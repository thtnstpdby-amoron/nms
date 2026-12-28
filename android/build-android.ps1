# Builds the Android app from the command line (Windows). No Android Studio.
#   .\build-android.ps1            app for testing: nms-mobile-debug.apk
#   .\build-android.ps1 -Release   app signed with your own key, also put on the download page
#   .\build-android.ps1 -Test      runs the tests first
# Needs JDK 17. The Android SDK and Gradle are downloaded on the first run.
param([switch]$Release, [switch]$Test)
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot

$Sdk = Join-Path $HOME "android-sdk"
$GradleVersion = "8.7"
$Gradle = "$HOME\gradle-$GradleVersion\bin\gradle.bat"
$Tmp = Join-Path $HOME "tmp"
New-Item -ItemType Directory -Force -Path $Tmp | Out-Null

if (-not (Get-Command java -ErrorAction SilentlyContinue)) {
    Write-Host "Install a JDK first: winget install Microsoft.OpenJDK.17" -ForegroundColor Red
    exit 1
}
if ($Release -and -not (Test-Path "keystore.properties")) {
    Write-Host "keystore.properties is missing. README.md explains how to make your signing key." -ForegroundColor Red
    exit 1
}

if (-not (Test-Path "$Sdk\cmdline-tools\latest")) {
    New-Item -ItemType Directory -Force -Path "$Sdk\cmdline-tools" | Out-Null
    Write-Host "Downloading the Android command-line tools..."
    Invoke-WebRequest -UseBasicParsing -Uri "https://dl.google.com/android/repository/commandlinetools-win-11076708_latest.zip" -OutFile "$Tmp\cmd.zip"
    Expand-Archive -Path "$Tmp\cmd.zip" -DestinationPath "$Sdk\cmdline-tools" -Force
    Rename-Item -Path "$Sdk\cmdline-tools\cmdline-tools" -NewName "latest"
}
$env:ANDROID_HOME = $Sdk

if (-not ((Test-Path "$Sdk\platforms\android-34") -and (Test-Path "$Sdk\build-tools\34.0.0"))) {
    $SdkManager = "$Sdk\cmdline-tools\latest\bin\sdkmanager.bat"
    1..50 | ForEach-Object { "y" } | & $SdkManager --licenses | Out-Null
    & $SdkManager "platform-tools" "platforms;android-34" "build-tools;34.0.0"
    if ($LASTEXITCODE -ne 0) { exit 1 }
}

if (-not (Test-Path $Gradle)) {
    Write-Host "Downloading Gradle $GradleVersion..."
    Invoke-WebRequest -UseBasicParsing -Uri "https://services.gradle.org/distributions/gradle-$GradleVersion-bin.zip" -OutFile "$Tmp\gradle.zip"
    Expand-Archive -Path "$Tmp\gradle.zip" -DestinationPath $HOME -Force
}

Set-Content -Path "local.properties" -Value "sdk.dir=$($Sdk -replace '\\', '/')" -Encoding ascii

$Kind = if ($Release) { "release" } else { "debug" }
$Tasks = @()
if ($Test) { $Tasks += "testDebugUnitTest" }
$Tasks += if ($Release) { "assembleRelease" } else { "assembleDebug" }
& $Gradle --no-daemon @Tasks
if ($LASTEXITCODE -ne 0) {
    Write-Host "The build failed. The reason is in the lines above." -ForegroundColor Red
    exit 1
}

$Apk = "$PSScriptRoot\nms-mobile-$Kind.apk"
Copy-Item "app\build\outputs\apk\$Kind\app-$Kind.apk" $Apk -Force
if ($Release) {
    # The download page of the web client (System > Android App) offers this file.
    $Page = "$PSScriptRoot\..\client\public\app"
    New-Item -ItemType Directory -Force -Path $Page | Out-Null
    Copy-Item $Apk "$Page\nms.apk" -Force
    $Version = [regex]::Match((Get-Content "app\build.gradle.kts" -Raw), 'versionName = "([^"]+)"').Groups[1].Value
    $Hash = (Get-FileHash $Apk -Algorithm SHA256).Hash.ToLower()
    Set-Content -Path "$Page\version.json" -Value "{ `"version`": `"$Version`", `"size`": $((Get-Item $Apk).Length), `"sha256`": `"$Hash`" }" -Encoding ascii
    Write-Host "Also copied to client\public\app. Commit it to offer it on the download page." -ForegroundColor Green
}
Write-Host "`nAPK: $Apk" -ForegroundColor Green
Write-Host "Install over USB: & `"$Sdk\platform-tools\adb.exe`" install -r `"$Apk`"" -ForegroundColor Cyan
