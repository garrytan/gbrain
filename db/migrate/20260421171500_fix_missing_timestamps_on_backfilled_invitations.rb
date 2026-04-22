class FixMissingTimestampsOnBackfilledInvitations < ActiveRecord::Migration[8.1]
  # The first pass of BackfillConfirmPaidWebhookInvitations used
  # update_columns(status: "confirmed") and forgot to set confirmed_at +
  # responded_at, which EventInvitation#confirm! would normally populate.
  # Any dev DB that ran the buggy v1 has rows with status=confirmed but
  # null confirmed_at. The source migration has since been fixed, but
  # rows already written won't be re-written by a second run of the
  # source migration (migrations are one-shot).
  #
  # This migration is a no-op on a fresh DB (those rows already have
  # confirmed_at populated from the fixed source migration) and backfills
  # the missing timestamps on any DB that ran the buggy v1.

  def up
    scope = EventInvitation
      .where(status: "confirmed", needs_review: true)
      .where(confirmed_at: nil)

    fixed = 0
    scope.find_each do |inv|
      ts = inv.paid_at || inv.created_at || Time.current
      inv.update_columns(
        confirmed_at: inv.confirmed_at || ts,
        responded_at: inv.responded_at || ts
      )
      fixed += 1
    end

    say "Fixed missing confirmed_at/responded_at on #{fixed} invitation(s)"
  end

  def down
    # No-op: can't safely distinguish between "written by this backfill"
    # vs "written by a legitimate confirm!" after the fact.
    say "One-way data migration — down is a no-op"
  end
end
