// Type-only on purpose: a value import of bootstrapSession closes the require
// cycle bootstrapSession -> ensureDevSandboxCharacter -> database -> wikiService
// -> wikiLlmProvider -> apiClient. Callers invoke bootstrapSession directly.
import type { UserSnapshot } from '~/auth/bootstrapSession'
import {
  appCheckReady,
  acceptTermsFn as acceptTermsCallable,
  deleteCharacterFn as deleteCharacterCallable,
  getPublicCharacterFn as getPublicCharacterCallable,
  getUserCharactersFn as getUserCharactersCallable,
  syncCharacterFn as syncCharacterCallable,
  syncCharacterImagesFn as syncCharacterImagesCallable,
  updateUserProfileFn as updateUserProfileCallable,
  wikiLlmFn as wikiLlmCallable,
  wikiSyncFn as wikiSyncCallable,
  generateEmbeddingFn as generateEmbeddingCallable,
  convertDocumentTextFn as convertDocumentTextCallable,
} from '~/config/firebaseConfig'
import type { MemoryDump } from '@equationalapplications/expo-llm-wiki'

export interface WikiSyncOntologyManifest {
  node_types: { type: string; description: string }[]
  edge_types: { type: string; source_type: string; target_type: string; description: string }[]
}

export interface WikiSyncOntology {
  mode: 'strict' | 'emergent' | 'off'
  manifest: WikiSyncOntologyManifest | null
}

// The package's MemoryBundle has no `ontology` field (it lives in a separate table,
// reached only via wiki.getOntologyManifest/setOntologyManifest) — extend the wire
// type locally rather than widening the package's strict MemoryDump type.
export type WikiSyncBundle = MemoryDump['entities'][string] & { ontology?: WikiSyncOntology }
export type WikiSyncDump = Omit<MemoryDump, 'entities'> & {
  entities: Record<string, WikiSyncBundle>
}

export interface WikiSyncRequest {
  dump: WikiSyncDump
  /**
   * What this client can import. `forgottenEvents`: the client's core understands
   * `events.forgotten_at`, so the server may return forgotten (hollow) events. Older
   * clients would insert them as live, empty events, so the server withholds them.
   */
  capabilities?: { forgottenEvents?: boolean }
}

export interface WikiSyncResponse {
  remoteDump: WikiSyncDump
}

type Callable<Req, Res> = (payload: Req) => Promise<{ data: Res }>
type OptionalCallable<Req, Res> = (payload?: Req) => Promise<{ data: Res }>

const withAppCheck = <Req, Res>(callable: Callable<Req, Res>): Callable<Req, Res> => {
  return async (payload: Req) => {
    await appCheckReady
    return callable(payload)
  }
}

const withAppCheckOptional = <Req, Res>(
  callable: OptionalCallable<Req, Res>,
): OptionalCallable<Req, Res> => {
  return async (payload?: Req) => {
    await appCheckReady
    return callable(payload)
  }
}

export interface UpdateUserProfileRequest {
  displayName?: string | null
  avatarUrl?: string | null
  isProfilePublic?: boolean
  defaultCharacterId?: string | null
}

export type UpdateUserProfileResponse = UserSnapshot

export interface AcceptTermsRequest {
  termsVersion: string
}

export interface AcceptTermsResponse {
  success: boolean
}

export interface SyncCharacterPayload {
  id?: string
  name: string
  appearance?: string | null
  traits?: string | null
  emotions?: string | null
  context?: string | null
  voice?: string | null
  isPublic?: boolean
  createdAt?: string
  updatedAt?: string
}

export interface CharacterImageSnapshot {
  id: string
  characterId: string
  storagePath: string
  thumbPath: string | null
  mimeType: string
  source: 'generated' | 'uploaded' | 'imported' | 'chat'
  /** Client-minted message id this photo arrived on; null for avatars/imports. */
  messageId?: string | null
  createdAt: string | null
  /** Non-null marks a tombstone: the authoritative signal to delete locally. */
  deletedAt: string | null
}

export interface SyncCharacterImagesRequest {
  characterId: string
  images: {
    id: string
    storagePath: string
    thumbPath?: string | null
    mimeType?: string
    source: 'generated' | 'uploaded' | 'imported' | 'chat'
    messageId?: string | null
  }[]
  deletedImageIds?: string[]
  activeImageId?: string | null
}

export interface SyncCharacterImagesResponse {
  /** Ids the server evicted under the cap; the client applies the same deletion. */
  evictedImageIds: string[]
  images: CharacterImageSnapshot[]
}

export interface CharacterSnapshot {
  id: string
  userId: string
  name: string
  appearance: string | null
  traits: string | null
  emotions: string | null
  context: string | null
  voice?: string | null
  isPublic: boolean
  createdAt: string
  updatedAt: string
  ownerUserId: string
  activeImageId?: string | null
  images?: CharacterImageSnapshot[]
  /** 15-minute V4 signed URL for the owner's active master, for import only. */
  avatarSignedUrl?: string | null
}

export interface SyncCharacterRequest {
  character: SyncCharacterPayload
}

export interface DeleteCharacterRequest {
  characterId: string
}

export interface DeleteCharacterResponse {
  success: boolean
}

export interface GetUserCharactersResponse {
  characters: CharacterSnapshot[]
}

export interface GetPublicCharacterRequest {
  characterId: string
}

export const updateUserProfile = withAppCheck(
  updateUserProfileCallable as Callable<UpdateUserProfileRequest, UpdateUserProfileResponse>,
)

export const acceptTermsFn = withAppCheck(
  acceptTermsCallable as Callable<AcceptTermsRequest, AcceptTermsResponse>,
)

export const syncCharacterFn = withAppCheck(
  syncCharacterCallable as Callable<SyncCharacterRequest, CharacterSnapshot>,
)
export const deleteCharacterFn = withAppCheck(
  deleteCharacterCallable as Callable<DeleteCharacterRequest, DeleteCharacterResponse>,
)
export const getUserCharactersFn = withAppCheckOptional(
  getUserCharactersCallable as OptionalCallable<void, GetUserCharactersResponse>,
)

export const getPublicCharacterFn = withAppCheck(
  getPublicCharacterCallable as Callable<GetPublicCharacterRequest, CharacterSnapshot>,
)

export const syncCharacterImagesFn = withAppCheck(
  syncCharacterImagesCallable as Callable<SyncCharacterImagesRequest, SyncCharacterImagesResponse>,
)

export interface WikiLlmRequest {
  systemPrompt: string
  userPrompt: string
}

export interface WikiLlmResponse {
  text: string
}

// Keep in sync with GenerateEmbeddingTaskType in functions/src/generateEmbedding.ts
export type GenerateEmbeddingTaskType =
  'RETRIEVAL_DOCUMENT' | 'RETRIEVAL_QUERY' | 'SEMANTIC_SIMILARITY'

export interface GenerateEmbeddingRequest {
  text: string
  taskType?: GenerateEmbeddingTaskType
}

export interface GenerateEmbeddingResponse {
  embedding: number[]
}

export const wikiLlm = withAppCheck(wikiLlmCallable as Callable<WikiLlmRequest, WikiLlmResponse>)

export const wikiSync = withAppCheck(
  wikiSyncCallable as Callable<WikiSyncRequest, WikiSyncResponse>,
)

export const generateEmbedding = withAppCheck(
  generateEmbeddingCallable as Callable<GenerateEmbeddingRequest, GenerateEmbeddingResponse>,
)

export interface ConvertDocumentTextRequest {
  filename: string
  mimeType: string
  contentBase64: string
}

export interface ConvertDocumentTextResponse {
  text: string
  truncated: boolean
}

export const convertDocumentText = withAppCheck(
  convertDocumentTextCallable as Callable<ConvertDocumentTextRequest, ConvertDocumentTextResponse>,
)
