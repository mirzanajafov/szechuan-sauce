import { committedCode, dockerInfo } from './environment.ts'
import { laptop } from './host.ts'
import { buildFromCommit, removeImages } from './images.ts'
import { holdingLab } from './lock.ts'
import { allSucceeded, cleaningUp } from './settle.ts'
import { adminUrl, cpusets, createNetwork, images, removeSystem, requireLayout, startPostgres } from './system.ts'
import { labTemplate } from './template.ts'

export interface Lab {
  commit: string
  admin: string
  template: string
}

export function withLab<T>(work: (lab: Lab) => Promise<T>): Promise<T> {
  return holdingLab(async () => {
    const commit = await committedCode()
    requireLayout(await dockerInfo(laptop))
    await removeSystem(laptop)
    return cleaningUp(async () => {
      await allSucceeded([buildFromCommit('api', commit), buildFromCommit('loadgen', commit)])
      await createNetwork(laptop)
      await startPostgres(laptop, cpusets.system)
      const admin = await adminUrl(laptop)
      return work({ commit, admin, template: await labTemplate(admin) })
    }, [() => removeSystem(laptop), () => removeImages(laptop, [images.api, images.loadgen])])
  })
}
