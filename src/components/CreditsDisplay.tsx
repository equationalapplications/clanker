import React from 'react'
import { View, StyleSheet, Platform } from 'react-native'
import { Card, Text, Button, Snackbar, useTheme } from 'react-native-paper'
import { useUserCredits } from '~/hooks/useUserCredits'
import LoadingIndicator from '~/components/LoadingIndicator'
import { makePackagePurchase } from '~/utilities/makePackagePurchase'
import { useBootstrapRefresh } from '~/hooks/useBootstrapRefresh'
import { useAuthSubscription } from '~/hooks/useAuthSnapshot'
import type { WebCheckoutLocks } from '~/hooks/useWebCheckoutSync'
import PowerOfferList from '~/components/PowerOfferList'
import { getPowerOffers, type OfferProductType } from '~/config/powerOfferCatalog'

interface CreditsDisplayProps {
  webCheckoutLocks?: WebCheckoutLocks
  expiredMessage?: string | null
  onDismissExpiredMessage?: () => void
  firstPurchaseMultiplier?: number | null
  /** Current subscribers see packs only. */
  isPremium?: boolean
}

export default function CreditsDisplay({
  webCheckoutLocks,
  expiredMessage,
  onDismissExpiredMessage,
  firstPurchaseMultiplier,
  isPremium = false,
}: CreditsDisplayProps) {
  const offers = getPowerOffers({ isPremium })
  const [purchasingProduct, setPurchasingProduct] = React.useState<OfferProductType | null>(null)
  const { data: credits, isLoading, error, refetch } = useUserCredits()
  const totalPower = credits?.totalCredits ?? 0
  const refreshBootstrap = useBootstrapRefresh()
  const subscription = useAuthSubscription()
  const { colors } = useTheme()
  const [isPurchasing, setIsPurchasing] = React.useState<'subscribe' | 'payg' | 'restore' | null>(
    null,
  )
  const [errorMessage, setErrorMessage] = React.useState<string | null>(null)
  const webPurchaseStartRef = React.useRef<'subscribe' | 'payg' | null>(null)
  const isWeb = Platform.OS === 'web'
  const purchaseErrorMessage = (e: any): string => {
    const code = typeof e?.code === 'string' ? e.code : undefined
    if (code === 'functions/invalid-argument') {
      return 'This app version is out of date — please refresh and try again.'
    }
    if (code === 'functions/already-exists' && typeof e?.message === 'string') {
      return e.message
    }
    return 'Purchase failed. Please try again.'
  }
  const isLocalWebPurchaseLocked =
    isWeb && (isPurchasing === 'subscribe' || isPurchasing === 'payg')
  const isSubscribeLocked = isWeb
    ? isLocalWebPurchaseLocked || !!webCheckoutLocks?.isSubscribeLocked
    : isPurchasing !== null
  const isPaygLocked = isWeb
    ? isLocalWebPurchaseLocked || !!webCheckoutLocks?.isPaygLocked
    : isPurchasing !== null
  const snackbarMessage = isWeb ? errorMessage : (errorMessage ?? expiredMessage)

  const handleDismissSnackbar = () => {
    setErrorMessage(null)
    if (!isWeb) {
      onDismissExpiredMessage?.()
    }
  }

  const tryStartPurchase = (purchaseType: 'subscribe' | 'payg') => {
    if (isWeb) {
      if (webPurchaseStartRef.current !== null) {
        return false
      }

      webPurchaseStartRef.current = purchaseType
    }

    setIsPurchasing(purchaseType)
    return true
  }

  const resetPurchaseState = () => {
    webPurchaseStartRef.current = null
    setIsPurchasing(null)
    setPurchasingProduct(null)
  }

  if (isLoading) {
    return <LoadingIndicator />
  }

  if (error) {
    return (
      <Card style={[styles.errorCard, { backgroundColor: colors.errorContainer }]}>
        <Card.Content>
          <Text variant="bodyMedium">Error loading credits</Text>
          <Button onPress={() => refetch()} mode="outlined" style={styles.retryButton}>
            Retry
          </Button>
        </Card.Content>
      </Card>
    )
  }

  const handleBuyCredits = async (productType: 'payg' | 'starter' = 'payg') => {
    if (!tryStartPurchase('payg')) {
      return
    }
    setPurchasingProduct(productType)

    try {
      const purchaseResult = await makePackagePurchase(productType)
      if (Platform.OS !== 'web' && purchaseResult != null) {
        refreshBootstrap('purchase')
      }
    } catch (e) {
      console.error(e)
      setErrorMessage(purchaseErrorMessage(e))
      if (Platform.OS === 'web') {
        resetPurchaseState()
      }
    } finally {
      if (Platform.OS !== 'web') {
        resetPurchaseState()
      }
    }
  }

  const handleSubscribe = async (productType: 'monthly_10' | 'monthly_20' = 'monthly_20') => {
    if (!tryStartPurchase('subscribe')) {
      return
    }
    setPurchasingProduct(productType)

    const currentProvider = Platform.OS === 'web' ? 'stripe' : 'revenuecat'
    const hasActiveOtherProviderSub =
      subscription?.planStatus === 'active' &&
      subscription?.planTier != null &&
      subscription.planTier !== 'free' &&
      subscription.subscriptionProvider != null &&
      subscription.subscriptionProvider !== currentProvider

    if (hasActiveOtherProviderSub) {
      setErrorMessage(
        subscription?.subscriptionProvider === 'revenuecat'
          ? 'You already have an active subscription on mobile. Manage it in the App Store or Play Store.'
          : 'You already have an active subscription on the web. Manage it at your account billing page.',
      )
      resetPurchaseState()
      return
    }

    try {
      const purchaseResult = await makePackagePurchase(productType)
      if (Platform.OS !== 'web' && purchaseResult != null) {
        refreshBootstrap('purchase')
      }
    } catch (e: any) {
      console.error(e)
      setErrorMessage(purchaseErrorMessage(e))
      if (Platform.OS === 'web') {
        resetPurchaseState()
      }
    } finally {
      if (Platform.OS !== 'web') {
        resetPurchaseState()
      }
    }
  }

  const handleRestore = async () => {
    setIsPurchasing('restore')
    try {
      refreshBootstrap('restore')
    } catch (e) {
      console.error('Restore failed:', e)
      setErrorMessage('Sync failed. Please try again.')
    } finally {
      setIsPurchasing(null)
    }
  }

  return (
    <>
      <Card style={styles.card}>
        <Card.Content>
          <Text variant="headlineSmall" style={styles.title}>
            Your Power
          </Text>

          <View style={styles.powerContainer}>
            <Text variant="displaySmall" style={[styles.powerCount, { color: colors.primary }]}>
              {totalPower}
            </Text>
            <Text variant="bodyMedium">Power Available</Text>
            {credits?.nextExpiryDate && totalPower > 0 && (
              <Text
                variant="bodySmall"
                style={[styles.expiryText, { color: colors.onSurfaceVariant }]}
              >
                Power expires {new Date(credits.nextExpiryDate).toLocaleDateString()}
              </Text>
            )}
          </View>

          <View style={styles.actionsContainer}>
            <PowerOfferList
              offers={offers}
              onPurchase={(productType) => {
                if (productType === 'payg' || productType === 'starter') {
                  void handleBuyCredits(productType)
                } else {
                  void handleSubscribe(productType)
                }
              }}
              loadingProduct={purchasingProduct}
              isDisabled={(offer) => (offer.kind === 'pack' ? isPaygLocked : isSubscribeLocked)}
              firstPurchaseMultiplier={firstPurchaseMultiplier}
            />
          </View>

          <Button
            mode="text"
            onPress={handleRestore}
            disabled={Platform.OS === 'web' ? isPurchasing === 'restore' : isPurchasing !== null}
            loading={isPurchasing === 'restore'}
            style={styles.restoreButton}
          >
            Sync Subscription & Power
          </Button>
          <Text
            variant="bodySmall"
            style={[styles.syncHelperText, { color: colors.onSurfaceVariant }]}
          >
            Use this if your subscription or Power aren&apos;t showing correctly.
          </Text>
        </Card.Content>
      </Card>

      <Snackbar
        visible={snackbarMessage !== null}
        onDismiss={handleDismissSnackbar}
        duration={4000}
      >
        {snackbarMessage}
      </Snackbar>
    </>
  )
}

const styles = StyleSheet.create({
  card: {
    margin: 16,
  },
  errorCard: {
    margin: 16,
  },
  title: {
    marginBottom: 16,
    textAlign: 'center',
  },
  powerContainer: {
    alignItems: 'center',
    marginBottom: 16,
  },
  powerCount: {
    fontWeight: 'bold',
  },
  expiryText: {
    marginTop: 6,
    textAlign: 'center',
  },
  actionsContainer: {
    gap: 8,
    marginBottom: 16,
  },
  actionButton: {
    marginVertical: 4,
  },
  restoreButton: {
    marginTop: 8,
  },
  syncHelperText: {
    textAlign: 'center',
    marginTop: 2,
    marginBottom: 8,
    paddingHorizontal: 16,
  },
  retryButton: {
    marginTop: 8,
  },
})
