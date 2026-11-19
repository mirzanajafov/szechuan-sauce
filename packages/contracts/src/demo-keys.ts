export const demoKeptForSeconds = 24 * 60 * 60

export function demoKeys(dropId: number) {
  const drop = `demo:${String(dropId)}`
  return { live: `${drop}:live`, verdict: `${drop}:verdict`, sent: `${drop}:sent`, crowd: `${drop}:crowd` }
}
