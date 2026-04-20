# Priority levels for SolidQueue job dispatch.
#
# Lower number = higher priority. The wildcard worker dequeues by priority ASC
# using index_solid_queue_poll_all.
#
# Names come from the domain (who is waiting and why), not the system mechanism.
# Queue assignment is derived from priority in ApplicationJob — set priority,
# get the right queue automatically.
#
module Priority
  module User
    # Someone clicked "log me in" or sent a chat message and is staring at
    # a loading spinner. Sub-second matters. If this lane backs up, signups
    # fail and people leave. Magic links, login, chat, comment processing.
    Waiting = 0

    # User-facing email and notifications. Late by minutes is fine; late
    # by hours is not. Welcome emails, digest sends, event invites,
    # response sends.
    Async = 10
  end

  module Admin
    # An admin is in the dashboard waiting on this to keep working.
    # Fact checks, image generation, digest preview generation,
    # ActiveStorage analyze/transform.
    Waiting = 20

    # Cron/scheduled jobs with monitoring. Not someone staring at a screen,
    # but late runs fire alerts. Backups, syncs, scans, snapshots.
    Scheduled = 30

    # Admin background tools nobody is staring at. Voice lab, journalist
    # corpus building, publication insights. Seconds-to-minutes is fine.
    Async = 40
  end

  # Content pipeline and analytics. Reingestion, post writers, recurring
  # cron jobs, analytics pruning, click tracking. No human expectation —
  # runs whenever the wildcard pool has capacity.
  Pipeline = 50

  ALL = [
    User::Waiting, User::Async,
    Admin::Waiting, Admin::Scheduled, Admin::Async,
    Pipeline
  ].freeze
end
