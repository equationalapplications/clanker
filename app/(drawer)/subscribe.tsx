import { useLocalSearchParams, useRouter } from 'expo-router'
import { useNavigation } from 'expo-router/react-navigation'
import React, { useState } from 'react'
import { logEvent } from '~/services/analyticsService'
import { ScrollView, StyleSheet, View, Platform, Linking } from 'react-native'
import { Card, Text, IconButton, Button, Snackbar, List, Divider } from 'react-native-paper'

import CreditsDisplay from '~/components/CreditsDisplay'
import { useIsPremium } from '~/hooks/useIsPremium'
import { useBootstrapRefresh } from '~/hooks/useBootstrapRefresh'
import { useWebCheckoutSync } from '~/hooks/useWebCheckoutSync'
import { makePackagePurchase, type ProductType } from '~/utilities/makePackagePurchase'
import { restorePurchases } from '~/config/revenueCatConfig'
import { APPLE_EULA_URL } from '~/config/constants'
import { usePowerBalance } from '~/hooks/usePowerBalance'
import { usePowerOffers } from '~/hooks/usePowerOffers'
import PowerOfferList from '~/components/PowerOfferList'
import DailyPowerClaim from '~/components/DailyPowerClaim'
import { getPowerOffers, type OfferProductType } from '~/config/powerOfferCatalog'
import { PRICING_COPY } from '~/config/pricingCopy'

export default function SubscribeScreen() {
  const router = useRouter()
  const navigation = useNavigation()
  const refreshBootstrap = useBootstrapRefresh()
  // Lets the web checkout callback (declared before usePowerOffers) refresh offers.
  const refreshOffersRef = React.useRef<() => Promise<void>>(async () => {})
  const handleWebCheckoutSucceeded = React.useCallback(() => {
    refreshBootstrap('purchase')
    void refreshOffersRef.current()
  }, [refreshBootstrap])
  const {
    locks: webCheckoutLocks,
    expiredMessage,
    clearExpiredMessage,
  } = useWebCheckoutSync({
    onCheckoutSucceeded: handleWebCheckoutSucceeded,
  })
  const isPremium = useIsPremium()

  // Override the drawer header title so the route-group name "(drawer)" never leaks through
  React.useLayoutEffect(() => {
    navigation.setOptions({ headerTitle: 'Subscribe' })
  }, [navigation])

  React.useEffect(() => {
    logEvent('subscribe_flow_started')
  }, [])

  const { totalPower } = usePowerBalance()
  const params = useLocalSearchParams<{ character?: string | string[] }>()
  const characterName = (Array.isArray(params.character) ? params.character[0] : params.character)
    ?.trim()
    .slice(0, 40)
  const {
    trial,
    firstPurchaseBonus,
    isClaiming,
    claimDaily,
    refresh: refreshOffers,
  } = usePowerOffers({ enabled: PRICING_COPY.showTrialAndBonus && !isPremium })
  React.useEffect(() => {
    refreshOffersRef.current = refreshOffers
  }, [refreshOffers])
  const offers = getPowerOffers({ isPremium })
  const [inFlightAction, setInFlightAction] = useState<OfferProductType | 'restore' | null>(null)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)

  const handleClaimDaily = async () => {
    try {
      const amount = await claimDaily()
      if (amount > 0) refreshBootstrap('manual')
    } catch (e) {
      console.error('Daily Power claim failed:', e)
      setErrorMessage('Could not claim free Power. Please try again.')
    }
  }

  const headline = isPremium
    ? 'Your Power Plan'
    : characterName
      ? `${characterName} is waiting for your reply`
      : 'Keep the conversation going'
  const subline = isPremium
    ? `You have ${totalPower.toLocaleString()} Power. Your plan refills every month.`
    : totalPower <= 0
      ? "You're out of Power. Top up and pick up right where you left off."
      : `You have ${totalPower.toLocaleString()} Power. Top up anytime.`

  const handlePurchase = async (productType: Extract<ProductType, OfferProductType>) => {
    setInFlightAction(productType)
    try {
      await makePackagePurchase(productType)
      refreshBootstrap('purchase')
      void refreshOffers()
    } catch (e) {
      console.error('Purchase failed:', e)
      setErrorMessage('Purchase failed. Please try again.')
    } finally {
      setInFlightAction(null)
    }
  }

  const handleRestore = async () => {
    setInFlightAction('restore')
    try {
      await restorePurchases()
      refreshBootstrap('restore')
    } catch (e) {
      console.error('Restore failed:', e)
      setErrorMessage('Restore failed. Please try again.')
    } finally {
      setInFlightAction(null)
    }
  }

  const handleOpenAppleEula = async () => {
    try {
      await Linking.openURL(APPLE_EULA_URL)
    } catch (e) {
      console.error('Failed to open Apple EULA URL:', e)
      setErrorMessage('Unable to open Apple EULA right now. Please try again.')
    }
  }

  const snackbarMessage = errorMessage ?? expiredMessage

  const handleDismissSnackbar = () => {
    setErrorMessage(null)
    clearExpiredMessage()
  }

  return (
    <View style={styles.container}>
      <ScrollView contentContainerStyle={styles.content}>
        <Card style={styles.card}>
          <Card.Content>
            <View style={styles.statusSection}>
              <Text variant="headlineMedium" style={styles.title}>
                {headline}
              </Text>

              <View style={styles.creditsStatus}>
                <Text variant="bodyLarge" style={styles.statusText}>
                  {subline}
                </Text>
                <Text variant="bodyMedium" style={styles.description}>
                  Power runs every reply, voice call and image.
                </Text>
              </View>
            </View>
          </Card.Content>
        </Card>

        {!isPremium && (
          <DailyPowerClaim trial={trial} isClaiming={isClaiming} onClaim={handleClaimDaily} />
        )}

        {Platform.OS === 'web' ? (
          <CreditsDisplay
            isPremium={isPremium}
            firstPurchaseMultiplier={
              firstPurchaseBonus?.eligible ? firstPurchaseBonus.multiplier : null
            }
            webCheckoutLocks={webCheckoutLocks}
            expiredMessage={expiredMessage}
            onDismissExpiredMessage={clearExpiredMessage}
          />
        ) : (
          <View style={styles.buttonContainer}>
            <PowerOfferList
              offers={offers}
              onPurchase={(productType) => void handlePurchase(productType)}
              loadingProduct={inFlightAction === 'restore' ? null : inFlightAction}
              isDisabled={() => inFlightAction !== null}
              firstPurchaseMultiplier={
                firstPurchaseBonus?.eligible ? firstPurchaseBonus.multiplier : null
              }
            />
            <Button
              mode="text"
              onPress={handleRestore}
              disabled={inFlightAction !== null}
              loading={inFlightAction === 'restore'}
              style={styles.restoreButton}
            >
              Restore Purchases
            </Button>
            {Platform.OS === 'ios' && (
              <View style={styles.purchaseLegalContainer}>
                <Text variant="bodySmall" style={styles.purchaseLegalText}>
                  By subscribing, you agree to the Terms of Use. Auto-renewable subscriptions are
                  billed through the Apple App Store. The Apple Standard EULA applies.
                </Text>
                <View style={styles.purchaseLegalLinksRow}>
                  <Button compact mode="text" onPress={() => router.push('/terms')}>
                    Terms of Use
                  </Button>
                  <Button compact mode="text" onPress={() => router.push('/privacy')}>
                    Privacy Policy
                  </Button>
                  <Button compact mode="text" onPress={handleOpenAppleEula}>
                    Apple EULA
                  </Button>
                </View>
              </View>
            )}
          </View>
        )}

        {!isPremium && (
          <Card style={styles.card}>
            <Card.Content>
              <Text variant="headlineSmall" style={styles.featuresTitle}>
                Why Buy Power?
              </Text>

              <View style={styles.featuresList}>
                <View style={styles.feature}>
                  <IconButton icon="image" size={24} />
                  <Text variant="bodyMedium">Generate character images using Power</Text>
                </View>

                <View style={styles.feature}>
                  <IconButton icon="message" size={24} />
                  <Text variant="bodyMedium">Send more chat and voice replies</Text>
                </View>

                <View style={styles.feature}>
                  <IconButton icon="account-group" size={24} />
                  <Text variant="bodyMedium">Create and manage more characters</Text>
                </View>

                <View style={styles.feature}>
                  <IconButton icon="star" size={24} />
                  <Text variant="bodyMedium">Priority support for paid customers</Text>
                </View>
              </View>
            </Card.Content>
          </Card>
        )}

        {/* Pricing section: per-action costs in Power */}
        <Card style={styles.card}>
          <Card.Content>
            <Text variant="headlineSmall" style={styles.featuresTitle}>
              How much Power does each action cost?
            </Text>
            <View style={styles.pricingList}>
              <Text variant="bodyMedium" style={styles.pricingRow}>
                • Text chat reply — 100 – 300 Power
              </Text>
              <Text variant="bodyMedium" style={styles.pricingRow}>
                • Image generation — 200 Power
              </Text>
              <Text variant="bodyMedium" style={styles.pricingRow}>
                • Document conversion — 200 Power
              </Text>
              <Text variant="bodyMedium" style={styles.pricingRow}>
                • Live voice — 200 Power / min
              </Text>
              <Text variant="bodyMedium" style={styles.pricingRow}>
                • Agent turns — 100 Power / loop
              </Text>
            </View>
          </Card.Content>
        </Card>

        <Card style={styles.card}>
          <Card.Content>
            <Text variant="headlineSmall" style={styles.featuresTitle}>
              Plan Comparison
            </Text>
            <View style={styles.featuresList}>
              <Text variant="bodyMedium">{`• ${PRICING_COPY.freeLine}`}</Text>
              {offers.map((offer) => (
                <Text variant="bodyMedium" key={offer.productType}>
                  {`• ${offer.name} — ${offer.power.toLocaleString()} Power for ${offer.price}${
                    offer.kind === 'subscription'
                      ? ', refills monthly'
                      : `, lasts ${PRICING_COPY.packValidity}`
                  }`}
                </Text>
              ))}
            </View>
          </Card.Content>
        </Card>

        <Card style={styles.card}>
          <Card.Content style={styles.legalCardContent}>
            <Text variant="headlineSmall" style={styles.featuresTitle}>
              Legal
            </Text>

            <List.Item
              title="Terms of Use"
              left={(props) => <List.Icon {...props} icon="file-document" />}
              right={(props) => <List.Icon {...props} icon="chevron-right" />}
              onPress={() => router.push('/terms')}
            />
            <Divider />
            <List.Item
              title="Privacy Policy"
              left={(props) => <List.Icon {...props} icon="shield-check" />}
              right={(props) => <List.Icon {...props} icon="chevron-right" />}
              onPress={() => router.push('/privacy')}
            />
            <Divider />
            <List.Item
              title="Apple Standard EULA"
              left={(props) => <List.Icon {...props} icon="apple" />}
              right={(props) => <List.Icon {...props} icon="chevron-right" />}
              onPress={handleOpenAppleEula}
            />
          </Card.Content>
        </Card>
      </ScrollView>

      <Snackbar
        visible={snackbarMessage !== null}
        onDismiss={handleDismissSnackbar}
        duration={4000}
      >
        {snackbarMessage}
      </Snackbar>
    </View>
  )
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  content: {
    padding: 16,
    paddingBottom: 32,
  },
  card: {
    marginBottom: 16,
  },
  statusSection: {
    alignItems: 'center',
    marginBottom: 16,
  },
  title: {
    textAlign: 'center',
    marginBottom: 16,
  },
  premiumStatus: {
    alignItems: 'center',
  },
  creditsStatus: {
    alignItems: 'center',
  },
  statusText: {
    textAlign: 'center',
    marginBottom: 8,
  },
  description: {
    textAlign: 'center',
    opacity: 0.7,
  },
  featuresTitle: {
    marginBottom: 16,
    textAlign: 'center',
  },
  featuresList: {
    gap: 12,
  },
  pricingList: {
    gap: 8,
    paddingHorizontal: 8,
  },
  pricingRow: {
    paddingVertical: 2,
  },
  feature: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 8,
  },
  buttonContainer: {
    marginTop: 16,
    gap: 16,
  },
  actionButton: {},
  restoreButton: {
    marginBottom: 10,
  },
  purchaseLegalContainer: {
    marginTop: 4,
    alignItems: 'center',
    gap: 4,
  },
  purchaseLegalText: {
    textAlign: 'center',
    opacity: 0.75,
  },
  purchaseLegalLinksRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'center',
    alignItems: 'center',
  },
  legalCardContent: {
    paddingHorizontal: 0,
  },
})
