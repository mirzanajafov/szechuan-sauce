export const openingMarginMs = 5000

export interface SlotLoad {
  dropCreatedAt: number
  readyBy: number
}

export function slotLoadProblems({ readyBy }: SlotLoad, startsAt: number): string[] {
  if (readyBy <= startsAt - openingMarginMs) return []
  return [
    `the slots weren't ready ${String(openingMarginMs)} ms before the start (ready by ${String(readyBy - startsAt)} ms from it), so the reconciler may compare inside the load`,
  ]
}
