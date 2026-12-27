/** An action that was refused, and why. */
export type Refused<Reason> = Readonly<{ ok: false; reason: Reason }>;

/**
 * The one shape for "did it happen?" (#2358): check `ok`, then read what the action produced or why it was refused.
 * `Context` is what a refusal hands back besides the reason, such as the unchanged state. `null` stays for lookups
 * that find nothing.
 */
export type Result<Done extends object, Reason, Context extends object = object> =
  | Readonly<{ ok: true } & Done>
  | (Refused<Reason> & Readonly<Context>);
