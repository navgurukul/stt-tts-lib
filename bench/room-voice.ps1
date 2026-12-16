# Plays the "user" clips for the real-room test from outside the browser, so
# that the browser's echo canceller does not know them. Reads clip ids from
# standard input, one per line, and answers each with the time it started.
param([string]$Clips)
$players = @{}
Get-ChildItem $Clips -Filter *.wav | ForEach-Object {
  $p = New-Object System.Media.SoundPlayer $_.FullName
  $p.Load()
  $players[$_.BaseName] = $p
}
[Console]::Out.WriteLine("ready")
while ($null -ne ($line = [Console]::In.ReadLine())) {
  $id = $line.Trim()
  if ($id -eq "quit") { break }
  if ($players.ContainsKey($id)) {
    $players[$id].Play()
    [Console]::Out.WriteLine("played $id " + [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())
  } else {
    [Console]::Out.WriteLine("missing $id")
  }
}
