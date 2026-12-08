// React Native Firebase – modular API (aligned with Firebase Web SDK)
import {
  User,
  getAuth,
  onAuthStateChanged as onAuthStateChangedMod,
  signOut as signOutMod,
} from '@react-native-firebase/auth'
import { getApp } from '@react-native-firebase/app'
import { getFunctions, httpsCallable } from '@react-native-firebase/functions'
import { initializeAppCheck } from '@react-native-firebase/app-check'
import { reportError } from '~/utilities/reportError'
import type {
  FetchProactiveMessagesRequest,
  FetchProactiveMessagesResponse,
  MarkProactiveReadRequest,
  MarkProactiveReadResponse,
  ScheduleWakeupRequest,
  ScheduleWakeupResponse,
} from '~/services/proactiveCallableTypes'

const firebaseApp = getApp()

async function initAppCheck() {
  await initializeAppCheck(firebaseApp, {
    provider: {
      providerOptions: {
        android: {
          provider: process.env.NODE_ENV !== 'production' ? 'debug' : 'playIntegrity',
          debugToken: process.env.EXPO_PUBLIC_APP_CHECK_DEBUG_TOKEN,
        },
        apple: {
          provider:
            process.env.NODE_ENV !== 'production' ? 'debug' : 'appAttestWithDeviceCheckFallback',
          debugToken: process.env.EXPO_PUBLIC_APP_CHECK_DEBUG_TOKEN,
        },
      },
    },
    isTokenAutoRefreshEnabled: true,
  })
}

// Exported so callers (e.g. bootstrapSession) can await App Check readiness
// before invoking callable functions that enforce App Check.
export const appCheckReady = initAppCheck().catch((err: unknown) => {
  reportError(err, 'App Check initialization')
  throw err
})

const auth = getAuth(firebaseApp)

// Mock user for local development sandbox
let mockUser: User | null = null

const getMockUser = (): User =>
  ({
    uid: 'local_test_user_123',
    email: 'dev@localhost.com',
    getIdToken: async () => 'mock_token_123',
  }) as unknown as User

const getCurrentUser = () => {
  if (process.env.NODE_ENV !== 'production' && process.env.EXPO_PUBLIC_USE_MOCK_AUTH === 'true') {
    if (!mockUser) mockUser = getMockUser()
    return mockUser
  }
  return auth.currentUser
}

const onAuthStateChanged = (callback: (user: User | null) => void) => {
  if (process.env.NODE_ENV !== 'production' && process.env.EXPO_PUBLIC_USE_MOCK_AUTH === 'true') {
    mockUser = getMockUser()
    callback(mockUser)
    return () => {}
  }
  return onAuthStateChangedMod(auth, callback)
}

const signOut = () => {
  if (process.env.NODE_ENV !== 'production' && process.env.EXPO_PUBLIC_USE_MOCK_AUTH === 'true') {
    mockUser = null
    return Promise.resolve()
  }
  return signOutMod(auth)
}

// Align Functions region with deployed backend (best practice per RNFirebase docs)
const functionsInstance = getFunctions(firebaseApp, 'us-central1')

const exchangeToken = httpsCallable(functionsInstance, 'exchangeToken')

const generateReplyFn = httpsCallable(functionsInstance, 'generateReply')

const generateImageFn = httpsCallable(functionsInstance, 'generateImage')
const summarizeTextFn = httpsCallable(functionsInstance, 'summarizeText')

const purchasePackageStripe = httpsCallable(functionsInstance, 'purchasePackageStripe')
const powerOffersFn = httpsCallable(functionsInstance, 'powerOffers')

const adminListUsersFn = httpsCallable(functionsInstance, 'adminListUsers')
const adminSetUserCreditsFn = httpsCallable(functionsInstance, 'adminSetUserCredits')
const adminSetUserSubscriptionFn = httpsCallable(functionsInstance, 'adminSetUserSubscription')
const adminClearTermsAcceptanceFn = httpsCallable(functionsInstance, 'adminClearTermsAcceptance')
const adminResetUserStateFn = httpsCallable(functionsInstance, 'adminResetUserState')
const adminDeleteUserFn = httpsCallable(functionsInstance, 'adminDeleteUser')
const deleteMyAccountFn = httpsCallable(functionsInstance, 'deleteMyAccount')
const updateUserProfileFn = httpsCallable(functionsInstance, 'updateUserProfile')
const acceptTermsFn = httpsCallable(functionsInstance, 'acceptTerms')
const syncCharacterFn = httpsCallable(functionsInstance, 'syncCharacter')
const deleteCharacterFn = httpsCallable(functionsInstance, 'deleteCharacter')
const getUserCharactersFn = httpsCallable(functionsInstance, 'getUserCharacters')
const getPublicCharacterFn = httpsCallable(functionsInstance, 'getPublicCharacter')
const syncCharacterImagesFn = httpsCallable(functionsInstance, 'syncCharacterImages')
const wikiLlmFn = httpsCallable(functionsInstance, 'wikiLlm', {
  timeout: 545_000,
})
const wikiSyncFn = httpsCallable(functionsInstance, 'wikiSync')
const generateEmbeddingFn = httpsCallable(functionsInstance, 'generateEmbedding')
const convertDocumentTextFn = httpsCallable(functionsInstance, 'convertDocumentText', {
  timeout: 545_000,
})
const registerExpoPushTokenFn = httpsCallable(functionsInstance, 'registerExpoPushToken')

// Proactive-scheduler callables. They belong here, with the other callables,
// rather than next to the services that use them: building one requires an app
// handle, and `getApp()` from '@react-native-firebase/app' throws in the web
// bundle because the native app registry is empty there. This module is the
// platform seam (see firebaseConfig.web.ts), so binding them here is what keeps
// the web build alive.
const fetchProactiveMessagesFn = httpsCallable<
  FetchProactiveMessagesRequest,
  FetchProactiveMessagesResponse
>(functionsInstance, 'fetchProactiveMessages')

const markProactiveReadFn = httpsCallable<MarkProactiveReadRequest, MarkProactiveReadResponse>(
  functionsInstance,
  'markProactiveRead',
)

const scheduleWakeupFn = httpsCallable<ScheduleWakeupRequest, ScheduleWakeupResponse>(
  functionsInstance,
  'scheduleWakeup',
)

export type FirebaseUser = User

export {
  firebaseApp,
  auth,
  getCurrentUser,
  onAuthStateChanged,
  signOut,
  exchangeToken,
  generateReplyFn,
  generateImageFn,
  summarizeTextFn,
  purchasePackageStripe,
  powerOffersFn,
  adminListUsersFn,
  adminSetUserCreditsFn,
  adminSetUserSubscriptionFn,
  adminClearTermsAcceptanceFn,
  adminResetUserStateFn,
  adminDeleteUserFn,
  convertDocumentTextFn,
  registerExpoPushTokenFn,
  deleteMyAccountFn,
  updateUserProfileFn,
  acceptTermsFn,
  syncCharacterFn,
  deleteCharacterFn,
  getUserCharactersFn,
  getPublicCharacterFn,
  syncCharacterImagesFn,
  wikiLlmFn,
  wikiSyncFn,
  generateEmbeddingFn,
  fetchProactiveMessagesFn,
  markProactiveReadFn,
  scheduleWakeupFn,
}
