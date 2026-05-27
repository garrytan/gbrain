# frozen_string_literal: true

require "test_helper"

class AdminAuthorizationCoverageTest < ActiveSupport::TestCase
  # Controllers that intentionally have no permit declarations.
  # They are protected by default-deny (super-admin-only).
  # When opening a controller to non-super-admin roles, remove it from
  # this list and add `permit` declarations instead.
  ADMIN_ONLY_CONTROLLERS = %w[
    Admin::ActblueCsvImportsController
    Admin::ActblueWebhookEventsController
    Admin::ActionGroupsController
    Admin::ActionGroupSuggestionsController
    Admin::ActionGroupTopicsController
    Admin::ApiCostsController
    Admin::AwardCategoriesController
    Admin::AwardNomineesController
    Admin::AwardsController
    Admin::AuditEventsController
    Admin::BallotMeasuresController
    Admin::BackgroundRunsController
    Admin::BallotpediaImportsController
    Admin::BlockedAccountsController
    Admin::BlocksController
    Admin::BookmarkFoldersController
    Admin::BundleMergeGroupsController
    Admin::CandidaciesController
    Admin::CandidacyPhotosController
    Admin::CaptainController
    Admin::ChannelsController
    Admin::CivicAlertsController
    Admin::ChatsController
    Admin::CommentsController
    Admin::ContentBundlesController
    Admin::ContentMediaController
    Admin::ContentSourcesController
    Admin::CronDashboardController
    Admin::DashboardController
    Admin::DeliverabilityController
    Admin::DeviceBlocksController
    Admin::DigestsController
    Admin::DocsController
    Admin::DuplicatesController
    Admin::ElectionsController
    Admin::EmailBlocksController
    Admin::EmailRunsController
    Admin::EmailStatsController
    Admin::GenericEmailRunsController
    Admin::GenericEmailRunUserEmailsController
    Admin::EventsController
    Admin::Events::YouShouldMeetController
    Admin::FeatureFlagsController
    Admin::HighlighterController
    Admin::IdentityBlocksController
    Admin::InboxController
    Admin::InboxResponsesController
    Admin::IpBlocksController
    Admin::LinkedEmailsController
    Admin::MembershipsController
    Admin::NewsBiasController
    Admin::NewsBiasEntitiesController
    Admin::NewsBiasFiguresController
    Admin::Odo::BaseController
    Admin::Odo::ContextsController
    Admin::Odo::LabController
    Admin::Odo::UsersController
    Admin::Odo::VoicesController
    Admin::Odo::WorkbenchController
    Admin::OrganizationsController
    Admin::PostVersionsController
    Admin::ProcessingRunsController
    Admin::PublicationsController
    Admin::RaceChangeAlertsController
    Admin::RacesController
    Admin::StoriesController
    Admin::StoryFinderController
    Admin::StuckJobsController
    Admin::TakedownsController
    Admin::UserDeletionsController
    Admin::UserEmailsController
    Admin::UserMapsController
    Admin::UserNotesController
    Admin::UsersController
    Admin::VideoGensController
    Admin::XAccountsController
    Admin::XPostsController
    Admin::XThreadsController
    Newsrooms::BaseController
  ].freeze

  test "every admin controller has permit declarations or is on the allowlist" do
    Rails.application.eager_load!

    uncovered = Admin::BaseController.descendants.reject { |c|
      c.permit_declarations.any? || ADMIN_ONLY_CONTROLLERS.include?(c.name)
    }

    assert_empty uncovered,
      "Controllers without permit declarations or allowlist entry: #{uncovered.map(&:name).join(', ')}. " \
      "Add permit declarations or add to ADMIN_ONLY_CONTROLLERS in this test."
  end
end
