import React from 'react'
import { StyleSheet } from 'react-native'
import { Button, Card, Text } from 'react-native-paper'
import type { TrialOffer } from '~/hooks/usePowerOffers'

interface DailyPowerClaimProps {
  trial: TrialOffer | null
  isClaiming: boolean
  onClaim: () => void
}

/** Free-trial daily claim card. Renders nothing outside the trial window. */
export default function DailyPowerClaim({ trial, isClaiming, onClaim }: DailyPowerClaimProps) {
  if (!trial?.eligible || trial.dayIndex === null) return null
  const day = trial.dayIndex + 1
  const total = trial.dayIndex + trial.daysRemaining
  return (
    <Card style={styles.card} testID="daily-power-claim">
      <Card.Content style={styles.content}>
        <Text variant="titleMedium">{`Free Power — day ${day} of ${total}`}</Text>
        {trial.claimableNow ? (
          <Button
            testID="daily-power-claim-button"
            mode="contained-tonal"
            onPress={onClaim}
            loading={isClaiming}
            disabled={isClaiming}
          >
            {`Claim today's ${trial.claimAmount.toLocaleString()} Power`}
          </Button>
        ) : (
          <Text variant="bodyMedium" style={styles.muted}>
            {trial.daysRemaining > 1
              ? 'Claimed today. Come back tomorrow for more.'
              : 'Claimed — that was the last free day.'}
          </Text>
        )}
      </Card.Content>
    </Card>
  )
}

const styles = StyleSheet.create({
  card: {
    marginBottom: 16,
  },
  content: {
    alignItems: 'center',
    gap: 8,
  },
  muted: {
    opacity: 0.7,
    textAlign: 'center',
  },
})
