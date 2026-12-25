/** Runs `action` on the first call only, for a dismissal that several controls can trigger. */
export function once(action: () => void): () => void {
  let done = false;
  return () => {
    if (done) return;
    done = true;
    action();
  };
}
