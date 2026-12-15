import React from 'react'
import { StyleSheet, View } from 'react-native'
import { Button, Chip, Text } from 'react-native-paper'
import { PRICING_COPY } from '~/config/pricingCopy'
import {
  offerButtonLabel,
  type OfferProductType,
  type PowerOffer,
} from '~/config/powerOfferCatalog'

interface PowerOfferListProps {
  offers: PowerOffer[]
  onPurchase: (productType: OfferProductType) => void
  loadingProduct: OfferProductType | null
  isDisabled: (offer: PowerOffer) => boolean
  firstPurchaseMultiplier?: number | null
}

/** Purchase buttons with a concrete "what you get" line under each offer. */
export default function PowerOfferList({
  offers,
  onPurchase,
  loadingProduct,
  isDisabled,
  firstPurchaseMultiplier,
}: PowerOfferListProps) {
  return (
    <View style={styles.list}>
      {firstPurchaseMultiplier && firstPurchaseMultiplier > 1 ? (
        <Chip
          icon="gift"
          style={styles.bonus}
          testID="first-purchase-bonus"
          accessibilityLabel={`First purchase bonus: ${firstPurchaseMultiplier} times Power`}
        >
          {`${firstPurchaseMultiplier}× Power on your first purchase`}
        </Chip>
      ) : null}
      {offers.map((offer) => (
        <View key={offer.productType} style={styles.offer}>
          {offer.highlight ? (
            <Text variant="labelMedium" style={styles.highlight}>
              {offer.highlight}
            </Text>
          ) : null}
          <Button
            testID={`offer-${offer.productType}`}
            mode={offer.productType === 'monthly_20' ? 'contained' : 'outlined'}
            onPress={() => onPurchase(offer.productType)}
            disabled={isDisabled(offer)}
            loading={loadingProduct === offer.productType}
            accessibilityHint={[offer.highlight, offer.value].filter(Boolean).join('. ')}
          >
            {offerButtonLabel(offer)}
          </Button>
          <Text variant="bodySmall" style={styles.value}>
            {offer.kind === 'pack'
              ? `${offer.value}. Lasts ${PRICING_COPY.packValidity}.`
              : `${offer.value}, every month.`}
          </Text>
        </View>
      ))}
    </View>
  )
}

const styles = StyleSheet.create({
  list: {
    gap: 12,
  },
  bonus: {
    alignSelf: 'center',
  },
  offer: {
    gap: 4,
  },
  highlight: {
    textAlign: 'center',
    fontWeight: 'bold',
  },
  value: {
    textAlign: 'center',
    opacity: 0.75,
  },
})
