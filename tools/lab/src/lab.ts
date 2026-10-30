import { committedCode, dockerInfo } from './environment.ts'
import { laptop } from './host.ts'
import { buildFromCommit, missingImages, pull, removeImages } from './images.ts'
import { holdingLab } from './lock.ts'
import { allSucceeded, cleaningUp } from './settle.ts'
import { adminUrl, cpusets, createNetwork, images, publicImages, removeSystem, requireLayout, startPostgres } from './system.ts'

export interface Lab {
  commit: string
  admin: string
}

export function withLab<T>(work: (lab: Lab) => Promise<T>): Promise<T> {
  return holdingLab(async () => {
    const commit = await committedCode()
    requireLayout(await dockerInfo(laptop))
    await removeSystem(laptop)
    return cleaningUp(async () => {
      await allSucceeded([
        missingImages(laptop, publicImages).then((missing) => pull(laptop, missing)),
        buildFromCommit('api', commit),
        buildFromCommit('loadgen', commit),
      ])
      await createNetwork(laptop)
      await startPostgres(laptop, cpusets.system)
      return work({ commit, admin: await adminUrl(laptop) })
    }, [() => removeSystem(laptop), () => removeImages(laptop, [images.api, images.loadgen])])
  })
}
