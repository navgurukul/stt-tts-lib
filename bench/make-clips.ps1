# Generates the bench's voice clips with Windows' built-in voices (Windows only).
# Run from the repository root:  powershell -File bench/make-clips.ps1
# Output: bench/clips/*.wav (16 kHz mono) and bench/clips/meta.json with word timings.
# The clips are not committed. Any WAV files plus a meta.json of the same shape work,
# including recordings of real people: see bench/README.md.
$out = Join-Path $PSScriptRoot "clips"
New-Item -ItemType Directory -Force $out | Out-Null
Add-Type -AssemblyName System.Speech
$fmt = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)

# kind: turn (a full user turn), pre/post (two halves of a turn with a thinking pause between),
# stop (one-word interruptions the library knows), interrupt (sentences that interrupt),
# backchannel (should not interrupt), agent (the assistant's reply).
$items = @(
  @{ id="t1"; kind="turn"; text="My name is Ravi and I live in a small town near Pune." },
  @{ id="t2"; kind="turn"; text="I finished my homework and then I went out to play cricket." },
  @{ id="t3"; kind="turn"; text="Can you tell me what time the class starts tomorrow morning?" },
  @{ id="t4"; kind="turn"; text="I think the answer is forty two." },
  @{ id="t5"; kind="turn"; text="Yes." },
  @{ id="t6"; kind="turn"; text="Five." },
  @{ id="t7"; kind="turn"; text="Tell me more." },
  @{ id="p1a"; kind="pre"; text="I like eating cheese on," },
  @{ id="p1b"; kind="post"; text="toast with a little butter." },
  @{ id="p2a"; kind="pre"; text="The capital of India is," },
  @{ id="p2b"; kind="post"; text="New Delhi, I think." },
  @{ id="p3a"; kind="pre"; text="So what I want to say is that" },
  @{ id="p3b"; kind="post"; text="the plan needs more time." },
  @{ id="s1"; kind="stop"; text="Stop." },
  @{ id="s2"; kind="stop"; text="Wait." },
  @{ id="s3"; kind="stop"; text="No." },
  @{ id="s4"; kind="stop"; text="Hold on." },
  @{ id="s5"; kind="stop"; text="Pause." },
  @{ id="i1"; kind="interrupt"; text="Wait, I have a question about that." },
  @{ id="i2"; kind="interrupt"; text="Can you explain that again please?" },
  @{ id="i3"; kind="interrupt"; text="No, that is not what I asked." },
  @{ id="b1"; kind="backchannel"; text="Okay." },
  @{ id="b2"; kind="backchannel"; text="Right." },
  @{ id="a1"; kind="agent"; text="The water cycle describes how water moves around our planet." },
  @{ id="a2"; kind="agent"; text="First, the sun heats the oceans and the water turns into vapour." },
  @{ id="a3"; kind="agent"; text="Then the vapour rises, cools down and forms clouds in the sky." },
  @{ id="a4"; kind="agent"; text="Finally, the water falls back to the ground as rain or snow." }
)
$meta = @()
foreach ($v in @("Microsoft David Desktop", "Microsoft Zira Desktop")) {
  $s = New-Object System.Speech.Synthesis.SpeechSynthesizer
  try { $s.SelectVoice($v) } catch { Write-Output "Voice not installed: $v"; continue }
  $tag = if ($v -like "*David*") { "m" } else { "f" }
  $script:words = @()
  $s.add_SpeakProgress({ param($sender, $e) $script:words += [pscustomobject]@{ t = [int]$e.AudioPosition.TotalMilliseconds; w = $e.Text } })
  foreach ($it in $items) {
    if ($it.kind -eq "agent" -and $tag -ne "f") { continue }
    $script:words = @()
    $name = "{0}_{1}.wav" -f $it.id, $tag
    $s.SetOutputToWaveFile((Join-Path $out $name), $fmt); $s.Speak($it.text); $s.SetOutputToNull()
    $meta += [pscustomobject]@{ id = "$($it.id)_$tag"; file = $name; kind = $it.kind; voice = $tag; text = $it.text; words = @($script:words) }
  }
  $s.Dispose()
}
$json = $meta | ConvertTo-Json -Depth 5
[System.IO.File]::WriteAllText((Join-Path $out "meta.json"), $json, (New-Object System.Text.UTF8Encoding($false)))
"{0} clips written to {1}" -f $meta.Count, $out
