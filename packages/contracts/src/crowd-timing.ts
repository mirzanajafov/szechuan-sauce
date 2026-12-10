export const giveUpOnSoldOutMs = 60_000
export const settledPollMs = 500
export const checkBudgetMs = 10_000
const writeMarginMs = 30_000

export const verdictDueAfterTheSettleMs = giveUpOnSoldOutMs + settledPollMs + checkBudgetMs + writeMarginMs
