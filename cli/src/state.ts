import { hostname } from 'node:os'
import { join } from 'node:path'
import { isObject, readJson, statIfExists } from './fsx.ts'
import type { Manifest } from './manifest.ts'
import { assertResolvedInside } from './paths.ts'

export type State = { repo?: string; machine?: string }
export async function readState(home: string): Promise<State> {
  const path = join(home, '.orchestra/state.json')
  await assertResolvedInside(home, path)
  if (!(await statIfExists(path))?.isFile()) return {}
  const state = await readJson(path)
  if (!isObject(state)) throw new Error('invalid orchestra state')
  return {
    ...(typeof state.repo === 'string' ? { repo: state.repo } : {}),
    ...(typeof state.machine === 'string' ? { machine: state.machine } : {}),
  }
}
export function resolveMachine(machine: string | undefined, state: State, manifest: Manifest): string {
  return machine ?? state.machine ?? manifest.defaultMachine ?? hostname()
}
