import { type Host, pipe } from '../host.ts'
import { repo } from '../repo.ts'

export async function buildFromCommit(image: string, dockerfile: string, commit: string): Promise<void> {
  await pipe(
    ['git', '-C', repo, '-c', 'core.autocrlf=false', 'archive', '--format=tar', commit],
    ['docker', 'build', '--quiet', '--tag', image, '--file', dockerfile, '-'],
  )
}

export async function upload(server: string, image: string): Promise<void> {
  await pipe(['docker', 'save', image], ['ssh', '-C', server, 'docker load'])
}

async function present(host: Host, image: string): Promise<boolean> {
  return (await host.docker(['image', 'ls', '-q', image])).trim() !== ''
}

export async function missingImages(host: Host, images: readonly string[]): Promise<string[]> {
  const missing: string[] = []
  for (const image of images) if (!(await present(host, image))) missing.push(image)
  return missing
}

export async function pull(host: Host, images: readonly string[]): Promise<void> {
  for (const image of images) await host.docker(['pull', '-q', image])
}

export async function removeImages(host: Host, images: readonly string[]): Promise<void> {
  for (const image of images) if (await present(host, image)) await host.docker(['rmi', image])
}
