import { committedCode, dockerInfo } from './environment.ts'
import { laptop } from './host.ts'
import { type BuiltImage, buildFromCommit, missingImages, pull, removeImages } from './images.ts'
import { holdingLab } from './lock.ts'
import type { Plan } from './runs.ts'
import { allSucceeded, cleaningUp } from './settle.ts'
import { adminUrl, type CpuSplit, createNetwork, images, labImages, removeSystem, requireLayout, startPostgres } from './system.ts'

export interface Lab {
  commit: string
  admin: string
  split: CpuSplit
  images: readonly string[]
}

export function builtFor(plans: readonly Plan[]): BuiltImage[] {
  const mutants = plans.some((plan) => plan.kind === 'drop' && plan.mutants !== undefined)
  return mutants ? ['api', 'loadgen', 'apiMutants'] : ['api', 'loadgen']
}

export function withLab<T>(split: CpuSplit, work: (lab: Lab) => Promise<T>, plans: readonly Plan[] = []): Promise<T> {
  const built = builtFor(plans)
  return holdingLab(async () => {
    const commit = await committedCode()
    requireLayout(await dockerInfo(laptop))
    await removeSystem(laptop)
    return cleaningUp(async () => {
      await allSucceeded([
        missingImages(laptop, labImages).then((missing) => pull(laptop, missing)),
        ...built.map((image) => buildFromCommit(image, commit)),
      ])
      await createNetwork(laptop)
      await startPostgres(laptop, split.cpusets.system)
      return work({ commit, admin: await adminUrl(laptop), split, images: [...labImages, ...built.map((image) => images[image])] })
    }, [() => removeSystem(laptop), () => removeImages(laptop, [images.api, images.apiMutants, images.loadgen])])
  })
}
