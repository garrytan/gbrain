# Determines sync frequency mode based on election date proximity.
#
#   days_until = (election.date - Date.current).to_i
#
#   ┌──────────────────────────────────┬───────────────┬─────────────────────┐
#   │ Condition                        │ Mode          │ CA SOS frequency    │
#   ├──────────────────────────────────┼───────────────┼─────────────────────┤
#   │ No upcoming election             │ :idle         │ skip                │
#   │ days_until > 45                  │ :normal       │ skip                │
#   │ days_until 1..45                 │ :pre_election │ daily               │
#   │ days_until == 0                  │ :election_day │ every 30 min        │
#   │ days_until -14..-1 (post)       │ :counting     │ every 6 hours       │
#   │ days_until < -14                 │ :certified    │ one final sync      │
#   └──────────────────────────────────┴───────────────┴─────────────────────┘
#
# Override: SYNC_MODE=election_day bin/rails election_data:sync
class SyncModeResolver
  MODES = %i[idle normal pre_election election_day counting certified].freeze

  # Source → which modes it should sync in
  SYNC_SCHEDULE = {
    vote_smart: %i[normal pre_election],
    ca_sos: %i[pre_election election_day counting certified],
    sf_elections: %i[normal pre_election]
  }.freeze

  def self.resolve(election = nil)
    election ||= Election.upcoming.first
    return :idle unless election

    days_until = (election.date - Date.current).to_i

    case days_until
    when (46..) then :normal
    when (1..45) then :pre_election
    when 0 then :election_day
    when (-14..-1) then :counting
    else :certified
    end
  end

  def self.should_sync?(source, mode)
    return false if mode == :idle
    SYNC_SCHEDULE.fetch(source, []).include?(mode)
  end
end
