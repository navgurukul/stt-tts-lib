# Says the voice check's phrases aloud with a Windows voice, in place of a
# person: `npm run bench:voice -- --yes --robot`. It runs outside the browser,
# so the browser's echo canceller does not know the voice and treats it as a
# voice in the room. Reads one phrase per line from standard input and answers
# each with the time it began to speak.
param([string]$Voice = "Microsoft David Desktop")
Add-Type -AssemblyName System.Speech
$s = New-Object System.Speech.Synthesis.SpeechSynthesizer
try { $s.SelectVoice($Voice) } catch {
  [Console]::Out.WriteLine("missing " + $Voice)
  exit 1
}
$s.SetOutputToDefaultAudioDevice()
# The first phrase is slow to start unless the engine has spoken once.
$s.Volume = 0
$s.Speak("ready")
$s.Volume = 100
[Console]::Out.WriteLine("ready " + $s.Voice.Name)
while ($null -ne ($line = [Console]::In.ReadLine())) {
  $text = $line.Trim()
  if ($text -eq "quit") { break }
  if ($text) {
    $s.SpeakAsyncCancelAll()
    [void]$s.SpeakAsync($text)
    [Console]::Out.WriteLine("said " + [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())
  }
}
