/**
 * What to tell the user when listening could not start.
 *
 * A page cannot make the browser ask for the microphone a second time once
 * the user has chosen "Block": the request then fails at once, with no
 * prompt. So the app has to say where the setting is.
 */
export async function explainStartFailure(failure: {
  code: string;
  message: string;
}): Promise<string> {
  if (failure.code !== "not-allowed") {
    return `startTranscription() failed: ${failure.message}`;
  }
  let state: PermissionState | "unknown" = "unknown";
  try {
    const status = await navigator.permissions.query({
      name: "microphone" as PermissionName,
    });
    state = status.state;
  } catch {
    // This browser cannot tell us; fall through to the general advice.
  }
  if (state === "denied") {
    return (
      "The microphone is blocked for this site, so the browser will not ask again. " +
      "Click the icon at the left of the address bar, set Microphone to Allow, " +
      "then press Start transcription again. The page does not need a reload."
    );
  }
  if (state === "granted") {
    return (
      "The site is allowed to use the microphone, but the browser itself is not. " +
      "Allow the microphone for the browser in the system's privacy settings, " +
      "then press Start transcription again."
    );
  }
  return "The microphone was not allowed. Press Start transcription again and choose Allow.";
}
