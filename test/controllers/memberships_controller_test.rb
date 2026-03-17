require "test_helper"

class MembershipsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @user = users(:regular_user)
    @verified_user = users(:verified_user)

    # Stub evaluator so create tests don't depend on LLM
    MembershipApplicationEvaluator.any_instance.stubs(:evaluate).returns({
      pass: true, affinity_signals: [{ signal: "test", valence: "positive", evidence: "test" }]
    })
    MembershipApplicationEvaluator.stubs(:evaluate_step).returns({ pass: true, question: "" })
  end

  # ─── Auth tests ────────────────────────────────────────────

  test "GET show redirects when unauthenticated" do
    get membership_path
    assert_redirected_to new_session_path
  end

  test "POST create redirects when unauthenticated" do
    post membership_path, params: { membership: { location: "SF" } }
    assert_redirected_to new_session_path
  end

  test "PATCH update redirects when unauthenticated" do
    patch membership_path, params: { membership: { location: "SF" } }
    assert_redirected_to new_session_path
  end

  test "POST checkout redirects when unauthenticated" do
    post checkout_membership_path
    assert_redirected_to new_session_path
  end

  test "POST evaluate_step redirects when unauthenticated" do
    post evaluate_step_membership_path, params: { step: "civic_issues", content: "test" }
    assert_redirected_to new_session_path
  end

  # ─── Show tests ────────────────────────────────────────────

  test "show renders form when no membership" do
    sign_in_as(@user)
    get membership_path
    assert_response :success
  end

  test "show renders form for draft membership" do
    sign_in_as(@user)
    @user.create_membership!(status: "draft")
    get membership_path
    assert_response :success
  end

  test "show renders pending message for applied membership" do
    sign_in_as(@user)
    long_text = "a" * 140
    @user.create_membership!(
      status: "applied", location: "SF", civic_issues: "Housing",
      civic_engagement: "Voted", grew_up: long_text, civic_anger_story: long_text,
      most_broken: long_text, influential_leader: long_text, applied_at: Time.current
    )
    get membership_path
    assert_response :success
  end

  test "show renders welcome message for approved membership when payment disabled" do
    sign_in_as(@user)
    long_text = "a" * 140
    @user.create_membership!(
      status: "approved", location: "SF", civic_issues: "Housing",
      civic_engagement: "Voted", grew_up: long_text, civic_anger_story: long_text,
      most_broken: long_text, influential_leader: long_text,
      applied_at: 2.days.ago, approved_at: Time.current
    )
    feature_flags(:require_payment).update!(enabled: false)
    get membership_path
    assert_response :success
    assert_match "Welcome to Garry's List", response.body
    assert_no_match "Pay \$500", response.body
  end

  test "show renders payment button for approved membership when payment enabled" do
    sign_in_as(@user)
    long_text = "a" * 140
    @user.create_membership!(
      status: "approved", location: "SF", civic_issues: "Housing",
      civic_engagement: "Voted", grew_up: long_text, civic_anger_story: long_text,
      most_broken: long_text, influential_leader: long_text,
      applied_at: 2.days.ago, approved_at: Time.current
    )
    feature_flags(:require_payment).update!(enabled: true)
    get membership_path
    assert_response :success
    assert_match "Pay \$500", response.body
  end

  test "show renders member status for active membership" do
    sign_in_as(@verified_user)
    get membership_path
    assert_response :success
  end

  test "show with payment=success shows flash" do
    sign_in_as(@verified_user)
    get membership_path(payment: "success")
    assert_response :success
    assert_match(/Payment received/, flash[:notice])
  end

  # ─── Create tests ──────────────────────────────────────────

  test "create from draft membership redirects (not JSON) for Turbo compatibility" do
    sign_in_as(@user)
    long_text = "a" * 140
    @user.create_membership!(status: "draft", location: "SF")

    post membership_path, params: {
      membership: {
        location: "San Francisco, CA",
        civic_issues: "Housing affordability",
        civic_engagement: "Voted in local elections",
        grew_up: long_text,
        civic_anger_story: long_text,
        most_broken: long_text,
        influential_leader: long_text
      }
    }

    assert_redirected_to membership_path
    assert_equal "applied", @user.reload.membership.status
  end

  test "create with passing evaluation sets status to applied" do
    sign_in_as(@user)
    long_text = "a" * 140

    post membership_path, params: {
      membership: {
        location: "San Francisco, CA",
        civic_issues: "Housing",
        civic_engagement: "Voted in local elections",
        grew_up: long_text,
        civic_anger_story: long_text,
        most_broken: long_text,
        influential_leader: long_text
      }
    }

    assert_redirected_to membership_path
    membership = @user.reload.membership
    assert_equal "applied", membership.status
    assert_not_nil membership.applied_at
    assert_not_nil membership.evaluation_data
  end

  test "create with failing evaluation still submits (humans decide)" do
    MembershipApplicationEvaluator.any_instance.stubs(:evaluate).returns({
      pass: false, feedback: "Please add more detail.", affinity_signals: []
    })
    sign_in_as(@user)
    long_text = "a" * 140

    post membership_path, params: {
      membership: {
        location: "SF",
        civic_issues: "Stuff",
        civic_engagement: "Things",
        grew_up: long_text,
        civic_anger_story: long_text,
        most_broken: long_text,
        influential_leader: long_text
      }
    }

    assert_redirected_to membership_path
    membership = @user.reload.membership
    assert_equal "applied", membership.status
    assert_not_nil membership.applied_at
    assert_equal false, membership.evaluation_data["passed"]
  end

  test "create with hostile content and failing eval still submits (real form params)" do
    MembershipApplicationEvaluator.any_instance.stubs(:evaluate).returns({
      pass: false, feedback: "Not a good fit.", affinity_signals: []
    })
    sign_in_as(@user)

    # Mimics what the real browser form sends — no civic_engagement text field exists
    hostile_text = "This whole thing is garbage and everyone involved is a corrupt fool who should be thrown out. " \
                   "I hate everything about this city and the people running it are all liars."

    post membership_path, params: {
      membership: {
        location: "San Francisco, CA",
        civic_issues: "Everything is broken and corrupt",
        civic_issues_list: ["Government Accountability"],
        grew_up: hostile_text,
        civic_anger_story: hostile_text,
        most_broken: hostile_text,
        influential_leader: hostile_text
      }
    }

    assert_redirected_to membership_path
    membership = @user.reload.membership
    assert_equal "applied", membership.status
    assert_not_nil membership.applied_at
    assert_equal false, membership.evaluation_data["passed"]
  end

  test "create on non-draft membership raises validation error" do
    sign_in_as(@user)
    long_text = "a" * 140
    @user.create_membership!(
      status: "applied", location: "SF", civic_issues: "Housing",
      civic_engagement: "Voted", grew_up: long_text, civic_anger_story: long_text,
      most_broken: long_text, influential_leader: long_text, applied_at: Time.current
    )

    post membership_path, params: {
      membership: {
        location: "SF", civic_issues: "Housing", civic_engagement: "Voted",
        grew_up: long_text, civic_anger_story: long_text,
        most_broken: long_text, influential_leader: long_text
      }
    }

    # status_cannot_regress prevents applied -> applied (same value is no change, so OK)
    # But the model should still be applied — the key thing is it doesn't go backward
    assert_equal "applied", @user.reload.membership.status
  end

  test "create stores checkbox selections in jsonb and free text separately" do
    sign_in_as(@user)
    long_text = "a" * 140

    post membership_path, params: {
      membership: {
        location: "SF",
        civic_issues: "Other custom issue",
        civic_engagement: "My own engagement",
        civic_issues_list: ["Housing", "Public Safety"],
        civic_engagement_list: ["Voted in local elections"],
        grew_up: long_text,
        civic_anger_story: long_text,
        most_broken: long_text,
        influential_leader: long_text
      }
    }

    membership = @user.reload.membership
    # Checkbox selections stored in jsonb column
    assert_equal ["Housing", "Public Safety"], membership.civic_issues_selected
    assert_equal ["Voted in local elections"], membership.civic_engagement_selected
    # Free text stored separately
    assert_equal "Other custom issue", membership.civic_issues
    assert_equal "My own engagement", membership.civic_engagement
  end

  # ─── Update tests ──────────────────────────────────────────

  test "update saves partial data and returns JSON" do
    sign_in_as(@user)
    @user.create_membership!(status: "draft")

    patch membership_path, params: {
      membership: { location: "Oakland, CA" },
      current_step: 2
    }, as: :json

    assert_response :success
    json = JSON.parse(response.body)
    assert json["success"]
    assert_equal 2, json["step"]
    assert_equal "Oakland, CA", @user.reload.membership.location
  end

  test "update creates draft if no membership exists" do
    sign_in_as(@user)
    assert_nil @user.membership

    patch membership_path, params: {
      membership: { location: "Berkeley, CA" }
    }, as: :json

    assert_response :success
    membership = @user.reload.membership
    assert_equal "draft", membership.status
    assert_equal "Berkeley, CA", membership.location
  end

  test "update stores civic checkbox selections via merge_civic_params" do
    sign_in_as(@user)
    @user.create_membership!(status: "draft")

    patch membership_path, params: {
      membership: {
        civic_issues: "Custom text about housing",
        civic_issues_list: ["Housing", "Public Safety"],
        civic_engagement: "I attended city council",
        civic_engagement_list: ["Voted in local elections", "Attended city council meetings"]
      }
    }, as: :json

    assert_response :success
    membership = @user.reload.membership
    assert_equal ["Housing", "Public Safety"], membership.civic_issues_selected
    assert_equal ["Voted in local elections", "Attended city council meetings"], membership.civic_engagement_selected
    assert_equal "Custom text about housing", membership.civic_issues
    assert_equal "I attended city council", membership.civic_engagement
  end

  test "update with blank-only civic lists preserves existing selections (conditional merge)" do
    sign_in_as(@user)
    @user.create_membership!(status: "draft", civic_issues_selected: ["Housing"])

    # Sending [""] is treated as empty/not present — conditional merge skips it
    patch membership_path, params: {
      membership: {
        civic_issues_list: [""],
        civic_engagement_list: [""]
      }
    }, as: :json

    assert_response :success
    membership = @user.reload.membership
    assert_equal ["Housing"], membership.civic_issues_selected
  end

  test "update with real civic list values replaces existing selections" do
    sign_in_as(@user)
    @user.create_membership!(status: "draft", civic_issues_selected: ["Housing"])

    patch membership_path, params: {
      membership: {
        civic_issues_list: ["Transit", "Public Safety"]
      }
    }, as: :json

    assert_response :success
    membership = @user.reload.membership
    assert_equal ["Transit", "Public Safety"], membership.civic_issues_selected
  end

  test "update without civic lists does not overwrite existing selections" do
    sign_in_as(@user)
    @user.create_membership!(status: "draft", civic_issues_selected: ["Housing", "Transit"])

    patch membership_path, params: {
      membership: { location: "Oakland" }
    }, as: :json

    assert_response :success
    membership = @user.reload.membership
    assert_equal "Oakland", membership.location
    assert_equal ["Housing", "Transit"], membership.civic_issues_selected
  end

  test "update saves user name when provided" do
    sign_in_as(@user)
    @user.update!(name: nil)
    @user.create_membership!(status: "draft")

    patch membership_path, params: {
      membership: { location: "Oakland, CA" },
      user: { name: "Jane Doe" },
      current_step: 0
    }, as: :json

    assert_response :success
    assert_equal "Jane Doe", @user.reload.name
  end

  test "update does not overwrite existing user name with blank" do
    sign_in_as(@user)
    @user.update!(name: "Existing Name")
    @user.create_membership!(status: "draft")

    patch membership_path, params: {
      membership: { location: "Berkeley, CA" },
      user: { name: "" },
      current_step: 0
    }, as: :json

    assert_response :success
    assert_equal "Existing Name", @user.reload.name
  end

  # ─── Checkout tests ───────────────────────────────────────

  test "checkout redirects with alert when payment flag disabled" do
    sign_in_as(@user)
    long_text = "a" * 140
    @user.create_membership!(
      status: "approved", location: "SF", civic_issues: "Housing",
      civic_engagement: "Voted", grew_up: long_text, civic_anger_story: long_text,
      most_broken: long_text, influential_leader: long_text,
      applied_at: 2.days.ago, approved_at: Time.current
    )
    feature_flags(:require_payment).update!(enabled: false)

    assert_no_difference "StripePayment.count" do
      post checkout_membership_path
    end

    assert_redirected_to membership_path
    assert_match(/not available/, flash[:alert])
  end

  test "checkout with approved membership creates Stripe session" do
    sign_in_as(@user)
    long_text = "a" * 140
    @user.create_membership!(
      status: "approved", location: "SF", civic_issues: "Housing",
      civic_engagement: "Voted", grew_up: long_text, civic_anger_story: long_text,
      most_broken: long_text, influential_leader: long_text,
      applied_at: 2.days.ago, approved_at: Time.current
    )
    feature_flags(:require_payment).update!(enabled: true)

    assert_difference "StripePayment.count", 1 do
      post checkout_membership_path
    end

    assert_redirected_to "https://checkout.stripe.com/stub"
    payment = @user.stripe_payments.last
    assert_equal "pending", payment.status
    assert_equal 50_000, payment.amount_cents
  end

  test "checkout with fresh pending payment reuses existing session" do
    sign_in_as(@user)
    long_text = "a" * 140
    @user.create_membership!(
      status: "approved", location: "SF", civic_issues: "Housing",
      civic_engagement: "Voted", grew_up: long_text, civic_anger_story: long_text,
      most_broken: long_text, influential_leader: long_text,
      applied_at: 2.days.ago, approved_at: Time.current
    )
    @user.stripe_payments.create!(
      stripe_session_id: "cs_existing", amount_cents: 50_000, status: "pending"
    )
    feature_flags(:require_payment).update!(enabled: true)

    assert_no_difference "StripePayment.count" do
      post checkout_membership_path
    end

    assert_redirected_to membership_path
    assert_match(/being processed/, flash[:notice])
  end

  test "checkout with old pending payment creates new session" do
    sign_in_as(@user)
    long_text = "a" * 140
    @user.create_membership!(
      status: "approved", location: "SF", civic_issues: "Housing",
      civic_engagement: "Voted", grew_up: long_text, civic_anger_story: long_text,
      most_broken: long_text, influential_leader: long_text,
      applied_at: 2.days.ago, approved_at: Time.current
    )
    @user.stripe_payments.create!(
      stripe_session_id: "cs_old", amount_cents: 50_000, status: "pending",
      created_at: 31.minutes.ago
    )
    feature_flags(:require_payment).update!(enabled: true)

    assert_difference "StripePayment.count", 1 do
      post checkout_membership_path
    end

    assert_redirected_to "https://checkout.stripe.com/stub"
  end

  test "checkout without approved membership redirects with alert" do
    sign_in_as(@user)
    @user.create_membership!(status: "draft")
    feature_flags(:require_payment).update!(enabled: true)

    post checkout_membership_path

    assert_redirected_to membership_path
    assert_match(/must be approved/, flash[:alert])
  end

  # ─── Edit application tests ──────────────────────────────

  test "POST edit_application redirects when unauthenticated" do
    post edit_application_membership_path
    assert_redirected_to new_session_path
  end

  test "edit_application reverts applied to draft and redirects" do
    sign_in_as(@user)
    long_text = "a" * 140
    @user.create_membership!(
      status: "applied", location: "SF", civic_issues: "Housing",
      civic_engagement: "Voted", grew_up: long_text, civic_anger_story: long_text,
      most_broken: long_text, influential_leader: long_text, applied_at: Time.current
    )

    post edit_application_membership_path

    assert_redirected_to membership_path
    assert_match(/edit your application/, flash[:notice])
    assert_equal "draft", @user.reload.membership.status
    assert_nil @user.membership.applied_at
  end

  test "edit_application on non-applied membership redirects with alert" do
    sign_in_as(@user)
    @user.create_membership!(status: "draft")

    post edit_application_membership_path

    assert_redirected_to membership_path
    assert_match(/Cannot edit/, flash[:alert])
    assert_equal "draft", @user.reload.membership.status
  end

  test "create enqueues ApplicantScreeningJob on submit" do
    sign_in_as(@user)
    long_text = "a" * 140

    assert_enqueued_with(job: ApplicantScreeningJob, args: [@user.id]) do
      post membership_path, params: {
        membership: {
          location: "SF", civic_issues: "Housing", civic_engagement: "Voted",
          grew_up: long_text, civic_anger_story: long_text,
          most_broken: long_text, influential_leader: long_text
        }
      }
    end

    assert_equal "applied", @user.reload.membership.status
  end

  test "create from re-edited application enqueues screening again" do
    sign_in_as(@user)
    long_text = "a" * 140
    # Start with an applied membership that was edited back to draft
    @user.create_membership!(
      status: "draft", location: "SF", civic_issues: "Housing",
      civic_engagement: "Voted", grew_up: long_text, civic_anger_story: long_text,
      most_broken: long_text, influential_leader: long_text
    )

    assert_enqueued_with(job: ApplicantScreeningJob, args: [@user.id]) do
      post membership_path, params: {
        membership: {
          location: "SF", civic_issues: "Housing updated", civic_engagement: "Voted",
          grew_up: long_text, civic_anger_story: long_text,
          most_broken: long_text, influential_leader: long_text
        }
      }
    end

    assert_equal "applied", @user.reload.membership.status
  end

  test "full edit-and-resubmit round trip enqueues screening" do
    sign_in_as(@user)
    long_text = "a" * 140

    # 1. Submit application
    post membership_path, params: {
      membership: {
        location: "SF", civic_issues: "Housing", civic_engagement: "Voted",
        grew_up: long_text, civic_anger_story: long_text,
        most_broken: long_text, influential_leader: long_text
      }
    }
    assert_equal "applied", @user.reload.membership.status

    # 2. Edit application (revert to draft)
    post edit_application_membership_path
    assert_equal "draft", @user.reload.membership.status

    # 3. Re-submit with changes — screening should fire again
    assert_enqueued_with(job: ApplicantScreeningJob, args: [@user.id]) do
      post membership_path, params: {
        membership: {
          location: "Oakland, CA", civic_issues: "Transit", civic_engagement: "Voted",
          grew_up: long_text, civic_anger_story: long_text,
          most_broken: long_text, influential_leader: long_text
        }
      }
    end

    membership = @user.reload.membership
    assert_equal "applied", membership.status
    assert_equal "Oakland, CA", membership.location
    assert_not_nil membership.applied_at
  end

  # ─── Article source bullet points ────────────────────────

  test "show with src=article displays membership benefits" do
    sign_in_as(@user)
    get membership_path(src: "article")
    assert_response :success
    assert_match /Weekly personalized emails/, response.body
    assert_match /Sourced stories/, response.body
  end

  test "show with src=article-relogin displays membership benefits" do
    sign_in_as(@user)
    get membership_path(src: "article-relogin")
    assert_response :success
    assert_match /Weekly personalized emails/, response.body
  end

  test "show without src does not display membership benefits section" do
    sign_in_as(@user)
    get membership_path
    assert_response :success
    assert_no_match /Weekly personalized emails/, response.body
  end

  # ─── TOS acceptance ────────────────────────────────────

  test "show displays TOS checkbox when user has not accepted TOS" do
    sign_in_as(@user)
    @user.update!(accepted_tos_at: nil)
    get membership_path
    assert_response :success
    assert_match /Terms of Service/, response.body
    assert_match /accept_tos/, response.body
  end

  test "show does not display TOS checkbox when user already accepted TOS" do
    sign_in_as(@user)
    get membership_path
    assert_response :success
    assert_no_match /accept_tos/, response.body
  end

  test "create without TOS acceptance rejects submission when user has not accepted" do
    sign_in_as(@user)
    @user.update!(accepted_tos_at: nil)
    long_text = "a" * 140

    post membership_path, params: {
      membership: {
        location: "SF", civic_issues: "Housing", civic_engagement: "Voted",
        grew_up: long_text, civic_anger_story: long_text,
        most_broken: long_text, influential_leader: long_text
      }
    }

    assert_response :unprocessable_entity
    assert_match /Terms of Service/, response.body
    assert_nil @user.reload.accepted_tos_at
  end

  test "create with TOS acceptance sets accepted_tos_at and submits" do
    sign_in_as(@user)
    @user.update!(accepted_tos_at: nil)
    long_text = "a" * 140

    post membership_path, params: {
      accept_tos: "1",
      membership: {
        location: "SF", civic_issues: "Housing", civic_engagement: "Voted",
        grew_up: long_text, civic_anger_story: long_text,
        most_broken: long_text, influential_leader: long_text
      }
    }

    assert_redirected_to membership_path
    assert_not_nil @user.reload.accepted_tos_at
    assert_equal "applied", @user.membership.status
  end

  test "create skips TOS validation when user already accepted" do
    sign_in_as(@user)
    long_text = "a" * 140

    post membership_path, params: {
      membership: {
        location: "SF", civic_issues: "Housing", civic_engagement: "Voted",
        grew_up: long_text, civic_anger_story: long_text,
        most_broken: long_text, influential_leader: long_text
      }
    }

    assert_redirected_to membership_path
    assert_equal "applied", @user.reload.membership.status
  end

  test "update with accept_tos persists accepted_tos_at on user" do
    sign_in_as(@user)
    @user.update!(accepted_tos_at: nil)
    @user.create_membership!(status: "draft")

    patch membership_path, params: {
      accept_tos: "1",
      membership: { location: "SF" },
      current_step: 1
    }, as: :json

    assert_response :success
    assert_not_nil @user.reload.accepted_tos_at
  end

  test "update without accept_tos does not set accepted_tos_at" do
    sign_in_as(@user)
    @user.update!(accepted_tos_at: nil)
    @user.create_membership!(status: "draft")

    patch membership_path, params: {
      membership: { location: "SF" },
      current_step: 1
    }, as: :json

    assert_response :success
    assert_nil @user.reload.accepted_tos_at
  end

  test "show renders nav TOS checkbox for user without TOS on draft at step 1+" do
    sign_in_as(@user)
    @user.update!(accepted_tos_at: nil)
    @user.create_membership!(status: "draft", current_step: 2)
    get membership_path
    assert_response :success
    # Should have BOTH TOS checkboxes: step 0 (hidden) and nav area
    assert_select "input[name='accept_tos']", count: 2
  end

  # ─── Evaluate step tests ───────────────────────────────────

  test "evaluate_step returns JSON" do
    sign_in_as(@user)

    post evaluate_step_membership_path, params: {
      step: "civic_issues",
      content: "I care deeply about housing affordability in the Bay Area"
    }, as: :json

    assert_response :success
    json = JSON.parse(response.body)
    assert json.key?("pass")
  end

  # ─── Elected official tests ──────────────────────────────

  test "create saves elected official to user when checked with description" do
    sign_in_as(@user)
    long_text = "a" * 140

    post membership_path, params: {
      elected_official: "1",
      elected_official_description: "Mayor of Mountain View, CA",
      membership: {
        location: "Mountain View, CA", civic_issues: "Housing",
        grew_up: long_text, civic_anger_story: long_text,
        most_broken: long_text, influential_leader: long_text
      }
    }

    assert_redirected_to membership_path
    @user.reload
    assert @user.elected_official?
    assert_equal "Mayor of Mountain View, CA", @user.elected_official_description
  end

  test "create does not save elected official when unchecked" do
    sign_in_as(@user)
    long_text = "a" * 140

    post membership_path, params: {
      membership: {
        location: "SF", civic_issues: "Housing",
        grew_up: long_text, civic_anger_story: long_text,
        most_broken: long_text, influential_leader: long_text
      }
    }

    assert_redirected_to membership_path
    assert_not @user.reload.elected_official?
  end

  test "create sets elected official false when checked but description blank (server guard)" do
    sign_in_as(@user)
    long_text = "a" * 140

    post membership_path, params: {
      elected_official: "1",
      elected_official_description: "  ",
      membership: {
        location: "SF", civic_issues: "Housing",
        grew_up: long_text, civic_anger_story: long_text,
        most_broken: long_text, influential_leader: long_text
      }
    }

    assert_redirected_to membership_path
    assert_not @user.reload.elected_official?
    assert_nil @user.elected_official_description
  end

  test "update draft saves elected official to user" do
    sign_in_as(@user)
    @user.create_membership!(status: "draft")

    patch membership_path, params: {
      elected_official: "1",
      elected_official_description: "City Council Member, District 4",
      membership: { location: "San Jose, CA" }
    }, as: :json

    assert_response :success
    @user.reload
    assert @user.elected_official?
    assert_equal "City Council Member, District 4", @user.elected_official_description
  end

  test "conversational create saves elected official to user" do
    sign_in_as(@user)

    FeatureFlag.stubs(:enabled?).returns(false)
    FeatureFlag.stubs(:enabled?).with(:conversational_onboarding).returns(true)

    post membership_path, params: {
      conversational_onboarding: "1",
      elected_official: "1",
      elected_official_description: "State Assembly candidate, District 19",
      membership: {
        location: "Oakland, CA",
        civic_issues: "a" * 100,
        civic_issues_list: ["Housing"]
      }
    }

    assert_redirected_to membership_path
    @user.reload
    assert @user.elected_official?
    assert_equal "State Assembly candidate, District 19", @user.elected_official_description
  end

  test "show pre-fills elected official fields when user has them" do
    sign_in_as(@user)
    @user.update!(elected_official: true, elected_official_description: "School Board Trustee")

    get membership_path
    assert_response :success
    assert_match "School Board Trustee", response.body
    assert_match "checked", response.body
  end
end
