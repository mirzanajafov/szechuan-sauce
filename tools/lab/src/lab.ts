import { committedCode, dockerInfo } from './environment.ts'
import { laptop } from './host.ts'
import { buildFromCommit, missingImages, pull, removeImages } from './images.ts'
import { holdingLab } from './lock.ts'
import type { Plan } from './runs.ts'
import { allSucceeded, cleaningUp } from './settle.ts'
import { adminUrl, type CpuSplit, createNetwork, images, labImages, removeSystem, requireLayout, startPostgres } from './system.ts'

export interface Lab {
  commit: string
  admin: string
  split: CpuSplit
}

export function withLab<T>(split: CpuSplit, work: (lab: Lab) => Promise<T>, plans: readonly Plan[] = []): Promise<T> {
  const mutants = plans.some((plan) => plan.kind === 'drop' && plan.mutants !== undefined)
  return holdingLab(async () => {
    const commit = await committedCode()
    requireLayout(await dockerInfo(laptop))
    await removeSystem(laptop)
    return cleaningUp(async () => {
      await allSucceeded([
        missingImages(laptop, labImages).then((missing) => pull(laptop, missing)),
        buildFromCommit('api', commit),
        buildFromCommit('loadgen', commit),
        ...(mutants ? [buildFromCommit('apiMutants', commit)] : []),
      ])
      await createNetwork(laptop)
      await startPostgres(laptop, split.cpusets.system)
      return work({ commit, admin: await adminUrl(laptop), split })
    }, [() => removeSystem(laptop), () => removeImages(laptop, [images.api, images.apiMutants, images.loadgen])])
  })
}
