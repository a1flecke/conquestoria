/** Recording canvas fixtures expose an operations array for draw-order assertions. */
export function recordRenderOperation(ctx: CanvasRenderingContext2D, operation: string): void {
  const operations = 'operations' in ctx ? ctx.operations : undefined;
  if (Array.isArray(operations)) operations.push(operation);
}
