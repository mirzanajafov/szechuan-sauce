import { type Host, pipe } from './host.ts'
import { repo } from './repo.ts'
import { images } from './system.ts'

const dockerfiles = {
  api: { file: 'apps/api/Dockerfile', target: [] },
  apiMutants: { file: 'apps/api/Dockerfile', target: ['--target', 'mutants'] },
  loadgen: { file: 'tools/loadgen/Dockerfile', target: [] },
}

export type BuiltImage = keyof typeof dockerfiles

export async function buildFromCommit(built: BuiltImage, commit: string): Promise<void> {
  const { file, target } = dockerfiles[built]
  await pipe(
    ['git', '-C', repo, '-c', 'core.autocrlf=false', 'archive', '--format=tar', commit],
    ['docker', 'build', '--quiet', ...target, '--tag', images[built], '--file', file, '-'],
  )
}

export async function upload(server: string, image: string): Promise<void> {
  await pipe(['docker', 'save', image], ['ssh', '-C', server, 'docker load'])
}

async function present(host: Host, image: string): Promise<boolean> {
  return (await host.docker(['image', 'ls', '-q', image])).trim() !== ''
}

export async function missingImages(host: Host, wanted: readonly string[]): Promise<string[]> {
  const missing: string[] = []
  for (const image of wanted) if (!(await present(host, image))) missing.push(image)
  return missing
}

export async function pull(host: Host, wanted: readonly string[]): Promise<void> {
  for (const image of wanted) await host.docker(['pull', '-q', image])
}

export async function removeImages(host: Host, unwanted: readonly string[]): Promise<void> {
  for (const image of unwanted) if (await present(host, image)) await host.docker(['rmi', image])
}
