/**
 * How a freshly fetched model list is presented and which model it leaves
 * selected, in the provider editor.
 */

import type { ModelOption } from '../../types'

/**
 * The list the form shows: preferred models first in their order, then models
 * the user entered by hand that the endpoint does not list, then the rest as
 * the endpoint returned them. A preferred id the list lacks is ignored.
 */
export function orderModels(
  fetched: readonly ModelOption[],
  preferred: readonly string[] = [],
  previous: readonly ModelOption[] = []
): ModelOption[] {
  const byId = new Map<string, ModelOption>()
  const typedIds = new Set(previous.filter(model => model.userAdded).map(model => model.id))
  for (const model of fetched) {
    if (!byId.has(model.id)) byId.set(model.id, typedIds.has(model.id) ? { ...model, userAdded: true } : model)
  }

  const first: ModelOption[] = []
  for (const id of preferred) {
    const model = byId.get(id)
    if (model) {
      first.push(model)
      byId.delete(id)
    }
  }

  // An entry kept from before stays only while the endpoint still does not list it.
  const handEntered = previous.filter(model => model.userAdded && !byId.has(model.id) && !first.some(item => item.id === model.id))

  return [...first, ...handEntered, ...byId.values()]
}

interface PickModelInput {
  models: readonly ModelOption[]
  preferred?: readonly string[]
  current: string
  /** The user picked or saved `current`, as opposed to it being a default. */
  currentChosen: boolean
}

interface ModelsToSaveInput {
  /** The list the form shows. */
  shown: readonly ModelOption[]
  /** The built-in provider's own list, used when the form shows none. */
  builtin: readonly ModelOption[]
  /** The model the account is saved with. */
  modelId: string
  /** The user applied `modelId` as a custom model ID. */
  typed: boolean
}

/**
 * The list an account is saved with. It always holds the chosen model. One the
 * user typed is marked as theirs, whether or not the list has it (a listed entry
 * keeps its name and capabilities), so a refresh never takes it away.
 */
export function modelsToSave({ shown, builtin, modelId, typed }: ModelsToSaveInput): ModelOption[] {
  const base = shown.length > 0 ? shown : builtin
  if (!base.some(model => model.id === modelId)) {
    return [{ id: modelId, name: modelId, ...(typed ? { userAdded: true as const } : {}) }, ...base]
  }
  return typed ? base.map(model => model.id === modelId ? { ...model, userAdded: true as const } : model) : [...base]
}

/** The model a new list leaves selected: the user's own choice, else a preferred one, else the first. */
export function pickModel({ models, preferred = [], current, currentChosen }: PickModelInput): string {
  const listed = (id: string) => models.some(model => model.id === id)
  if (currentChosen && current && listed(current)) return current
  const preference = preferred.find(listed)
  if (preference) return preference
  if (current && listed(current)) return current
  return models[0]?.id ?? ''
}

/**
 * What a new account offers before any list has been read: the models a preset
 * ships, else its preferred ids, so an account can be added while the gateway
 * is out of reach. The account's refresh replaces them later.
 */
export function seedModels(shipped: readonly ModelOption[] | undefined, preferred: readonly string[] | undefined): ModelOption[] {
  if (shipped?.length) return [...shipped]
  return (preferred ?? []).map(id => ({ id, name: id }))
}

interface SavingRefusalInput {
  /** The code the gateway's answer for the entered key carried, if it failed. */
  failureCode: string | undefined
  /** The form adds an account rather than editing a saved one. */
  addingAccount: boolean
  /** The user is giving the model ID themselves. */
  customModelGiven: boolean
}

/**
 * A new account is not created with a key the gateway refused. Only a refusal
 * counts: an unreachable gateway says nothing about the key, so the account may
 * be saved and its refresh settles it later. A model ID the user gives is their
 * own statement and goes through. A saved account may take any key: its card
 * then says the gateway refused it, and its chats fail with the gateway's words.
 */
export function refusesSaving({ failureCode, addingAccount, customModelGiven }: SavingRefusalInput): boolean {
  return failureCode === 'MODEL_FETCH_UNAUTHORIZED' && addingAccount && !customModelGiven
}
