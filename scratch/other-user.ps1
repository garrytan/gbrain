$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Threading;
using Microsoft.Win32.SafeHandles;

public static class OtherUser {
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool LogonUser(string user, string domain, string password, int type, int provider, out SafeAccessTokenHandle token);

  static SafeAccessTokenHandle token;
  static volatile bool stop;
  static Thread watcher;
  static HashSet<string> seen;
  static int looks;

  public static string SignIn(string user, string password) {
    if (!LogonUser(user, ".", password, 2, 0, out token)) throw new Win32Exception(Marshal.GetLastWin32Error());
    return WindowsIdentity.RunImpersonated(token, () => WindowsIdentity.GetCurrent().Name);
  }

  static string ReadOne(string file) {
    try {
      using (var s = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete)) { s.ReadByte(); }
      return "read";
    } catch (UnauthorizedAccessException) { return "denied"; } catch (Exception e) { return e.GetType().Name; }
  }

  public static string Read(string file) { return WindowsIdentity.RunImpersonated(token, () => ReadOne(file)); }

  public static string List(string folder) {
    return WindowsIdentity.RunImpersonated(token, () => {
      try { return "listed " + Directory.GetFileSystemEntries(folder).Length; }
      catch (UnauthorizedAccessException) { return "denied"; } catch (Exception e) { return e.GetType().Name; }
    });
  }

  public static void Watch(string folder) {
    stop = false; seen = new HashSet<string>(); looks = 0;
    watcher = new Thread(() => WindowsIdentity.RunImpersonated(token, () => {
      while (!stop) {
        try {
          foreach (var f in Directory.EnumerateFiles(folder, "*", SearchOption.AllDirectories)) if (!seen.Contains(f) && ReadOne(f) == "read") seen.Add(f);
        } catch (Exception) { }
        looks++;
      }
    }));
    watcher.Start();
  }

  public static int[] StopWatching() { stop = true; watcher.Join(); return new[] { seen.Count, looks }; }
}
'@

$name = 'other-user'
$password = 'Aa1!' + [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(16))
Write-Output "::add-mask::$password"
New-LocalUser -Name $name -Password (ConvertTo-SecureString $password -AsPlainText -Force) | Out-Null
Add-LocalGroupMember -SID 'S-1-5-32-545' -Member $name -ErrorAction SilentlyContinue
"Export made by: $([Security.Principal.WindowsIdentity]::GetCurrent().Name)"
"Read back by:   $([OtherUser]::SignIn($name, $password))"
"Its groups:     $((Get-LocalGroup | Where-Object { (Get-LocalGroupMember $_ -ErrorAction SilentlyContinue).Name -like "*\$name" }).Name -join ', ')"

$shared = 'C:\gbrain-shared'
New-Item -ItemType Directory $shared | Out-Null
Set-Content "$shared\plain.txt" 'an ordinary file'
$plain = [OtherUser]::Read("$shared\plain.txt")
"Ordinary file in the same folder: $plain"
$failures = @()
if ($plain -ne 'read') { $failures += 'the other user could not even read an ordinary file, so the check proves nothing' }

$brains = 'v0.60.881.0-brain-format25.gz', 'v0.60.881.0-shadow-format28.gz', 'v0.60.881.0-backup.gz'
$rows = @()
foreach ($brain in $brains) {
  $from = "$env:RUNNER_TEMP\$($brain -replace '\.gz$', '')"
  bun scratch/unpack.ts $brain $from
  if ($LASTEXITCODE -ne 0) { throw "could not unpack $brain" }
  foreach ($version in 'before', 'after') {
    $script = if ($version -eq 'before') { 'before/scripts/recover-rust-brain.ts' } else { 'scripts/recover-rust-brain.ts' }
    $out = "$shared\$version-$($brain -replace '\.gz$', '')"
    bun $script $from --to $out *> "$env:RUNNER_TEMP\export.log"
    if ($LASTEXITCODE -ne 0) { Get-Content "$env:RUNNER_TEMP\export.log"; throw "$version export of $brain exited $LASTEXITCODE" }
    # A second export while the other user keeps trying to open its files. Before the fix those open files can make the
    # last rename fail, so only the export after the fix has to succeed here.
    $watched = "$out-watched"
    [OtherUser]::Watch("$watched.partial")
    bun $script $from --to $watched *> "$env:RUNNER_TEMP\watched.log"
    $watchedExit = $LASTEXITCODE
    $during = [OtherUser]::StopWatching()
    if ($version -eq 'after' -and $watchedExit -ne 0) { Get-Content "$env:RUNNER_TEMP\watched.log"; $failures += "after ${brain}: the watched export exited $watchedExit" }
    $files = @(Get-ChildItem $out -Recurse -File -Force | ForEach-Object FullName)
    foreach ($f in $files) { [IO.File]::ReadAllBytes($f) | Out-Null }
    $answers = $files | ForEach-Object { [OtherUser]::Read($_) } | Group-Object -AsHashTable -AsString
    $read = @($answers['read']).Where({ $_ }).Count
    $denied = @($answers['denied']).Where({ $_ }).Count
    $listing = [OtherUser]::List($out)
    $rows += [pscustomobject]@{ brain = $brain; code = $version; files = $files.Count; other_user_read = $read; other_user_denied = $denied; folder = $listing; read_while_exporting = $during[0]; looks_while_exporting = $during[1]; watched_exit = $watchedExit }
    if ($files.Count -eq 0) { $failures += "$version $brain exported no files" }
    if ($version -eq 'before' -and $during[0] -eq 0) { $failures += "before ${brain}: the watcher read nothing, so its zero after the fix proves nothing" }
    if ($version -eq 'before' -and $read -ne $files.Count) { $failures += "before ${brain}: expected the other user to read all $($files.Count) files, read $read" }
    if ($version -eq 'after' -and ($denied -ne $files.Count -or $listing -ne 'denied' -or $during[0] -ne 0)) { $failures += "after ${brain}: $read read, $denied denied of $($files.Count), folder $listing, $($during[0]) read while exporting" }
    "--- permissions of $out"
    icacls $out
  }
}
$rows | Format-Table -AutoSize | Out-String -Width 220
$rows | ConvertTo-Json | Set-Content "$env:RUNNER_TEMP\result.json"
Remove-LocalUser $name
if ($failures) { $failures | ForEach-Object { "::error::$_" }; exit 1 }
'PASS: the other user read every file of every export made before the fix, and none made after it, during or after the export.'
