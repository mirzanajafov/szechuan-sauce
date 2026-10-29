import { type Host, pipe } from '../host.ts'
import { repo } from './environment.ts'

export async function buildFromHead(image: string, dockerfile: string): Promise<void> {
  await pipe(
    ['git', '-C', repo, '-c', 'core.autocrlf=false', 'archive', '--format=tar', 'HEAD'],
    ['docker', 'build', '--quiet', '--tag', image, '--file', dockerfile, '-'],
  )
}

export async function upload(server: string, image: string): Promise<void> {
  await pipe(['docker', 'save', image], ['ssh', '-C', server, 'docker load'])
}

export async function present(host: Host, image: string): Promise<boolean> {
  return (await host.docker(['image', 'ls', '-q', image])).trim() !== ''
}

export async function removeImages(host: Host, images: readonly string[]): Promise<void> {
  for (const image of images) if (await present(host, image)) await host.docker(['rmi', image])
}
