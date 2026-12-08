import { useCallback, useEffect, useMemo, useRef } from 'react'
import { StyleSheet, View } from 'react-native'
import { Text, Button } from 'react-native-paper'
import { useLocalSearchParams, useRouter } from 'expo-router'
import { createCheckoutChannel } from '~/utilities/checkoutChannel'
import {
  CHECKOUT_SCHEMA_VERSION,
  readCheckoutAttempts,
  upsertCheckoutAttempt,
} from '~/utilities/checkoutStateStore'
import { resolveCheckoutAttemptId } from '~/utilities/checkoutAttemptId'
import { resolveCheckoutUid } from '~/utilities/resolveCheckoutUid'
import { logEvent } from '~/services/analyticsService'

export default function CheckoutCancel() {
  const router = useRouter()
  const params = useLocalSearchParams<{ attemptId?: string | string[] }>()
  const hasTriggeredRef = useRef(false)
  const attemptId = useMemo(() => resolveCheckoutAttemptId(params.attemptId), [params.attemptId])

  const completeCancelAttempt = useCallback(async () => {
    if (hasTriggeredRef.current) {
      return
    }

    hasTriggeredRef.current = true

    const uid = await resolveCheckoutUid()
    const existing = attemptId && uid ? readCheckoutAttempts(uid)[attemptId] : undefined

    // The user came back from Stripe Checkout without paying. Only a still-pending
    // attempt counts: a reload, a history revisit after paying, or a bare visit
    // with no matching attempt must not log a cancel.
    if (existing?.status === 'pending' && attemptId) {
      logEvent('checkout_cancelled', {
        product_type: existing.productType,
        platform: 'web',
        attempt_id: attemptId,
      })
    }

    if (attemptId && uid) {
      if (existing) {
        const nextRecord = {
          ...existing,
          status: 'cancelled' as const,
          at: new Date().toISOString(),
          sourceTabId: 'checkout-cancel',
          schemaVersion: CHECKOUT_SCHEMA_VERSION,
        }

        const updateResult = upsertCheckoutAttempt(uid, nextRecord)
        if (updateResult.applied) {
          const payload = updateResult.record ?? nextRecord
          const channel = createCheckoutChannel({ uid })
          channel.publish({ type: 'CHECKOUT_CANCELLED', payload })
          channel.close()
        }
      }
    }
  }, [attemptId])

  const navigateBackToApp = useCallback(async () => {
    await completeCancelAttempt()
    router.replace('/')
  }, [completeCancelAttempt, router])

  const navigateToRetry = useCallback(async () => {
    await completeCancelAttempt()
    router.back()
  }, [completeCancelAttempt, router])

  // Record the cancel as soon as the page mounts, so leaving within the
  // redirect delay still logs it. completeCancelAttempt runs once per mount.
  useEffect(() => {
    void completeCancelAttempt()
  }, [completeCancelAttempt])

  useEffect(() => {
    const timer = setTimeout(() => {
      void navigateBackToApp()
    }, 3000)

    return () => clearTimeout(timer)
  }, [navigateBackToApp])

  return (
    <View style={styles.container}>
      <Text variant="headlineMedium" style={styles.title}>
        Checkout cancelled
      </Text>
      <Text variant="bodyLarge" style={styles.subtitle}>
        No charge was made. You can try again whenever {"you're"} ready.
      </Text>
      <Button
        mode="contained"
        testID="checkout-cancel-try-again"
        onPress={() => {
          void navigateToRetry()
        }}
        style={styles.button}
      >
        Try again
      </Button>
      <Button
        mode="text"
        testID="checkout-cancel-back-to-app"
        onPress={() => {
          void navigateBackToApp()
        }}
      >
        Back to app
      </Button>
    </View>
  )
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
    gap: 16,
  },
  title: {
    textAlign: 'center',
  },
  subtitle: {
    textAlign: 'center',
    opacity: 0.7,
  },
  button: {
    marginTop: 8,
  },
})
