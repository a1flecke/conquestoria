/** Builds a derived lookup on first use and keeps it. For data that never changes, such as a static catalog. */
export function once<T>(build: () => T): () => T {
  let built: { readonly value: T } | undefined;
  return () => (built ??= { value: build() }).value;
}

/**
 * Like `once`, but builds again when `size` changes. For a catalog a caller may extend in place (tests add fixture
 * entries); an edit that keeps the size is not noticed.
 */
export function oncePerSize<T>(size: () => number, build: () => T): () => T {
  let built: { readonly size: number; readonly value: T } | undefined;
  return () => {
    const current = size();
    if (built?.size !== current) built = { size: current, value: build() };
    return built.value;
  };
}
