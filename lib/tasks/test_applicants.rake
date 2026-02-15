namespace :test_applicants do
  desc "Generate 10 test applicants with complete applications, screenings, and welcome email generation queued"
  task generate: :environment do
    log_path = Rails.root.join("log/test_applicants.log")
    log_file = File.open(log_path, "w")
    log_file.sync = true
    log = ->(msg) {
      line = "[#{Time.current.strftime('%H:%M:%S.%L')}] #{msg}"
      puts line
      log_file.puts(line)
    }

    suffix = SecureRandom.hex(3) # 6 char random suffix shared across batch

    applicants = [
      {
        name: "Jane Chen",
        city: "Oakland", state: "CA",
        affinity_score: 72,
        affinity_reasoning: "Strong YIMBY alignment, tech founder, pro-housing, admires Wiener",
        admin_summary: "YIMBY tech founder, pro-housing, admires Wiener. Oakland parent, school board engaged.",
        essays: {
          why_join: "I've been following Garry's List since the Chesa recall. I run a small startup in Oakland and the permitting process for our ADU took 14 months. I want to connect with people who actually want to fix things instead of just complaining on Twitter.",
          civic_issues: "Housing affordability and building more units. The Bay Area needs to build its way out of the crisis. Also transit - BART needs serious reform.",
          most_broken: "The permitting process. 14 months for an ADU is insane. The bureaucracy is designed to prevent building, not enable it.",
          influential_leader: "Scott Wiener. He actually gets stuff done on housing even when the progressive wing tries to block everything.",
          grew_up: "Grew up in Fremont, the daughter of Taiwanese immigrants. Went to Cal for engineering, spent 3 years in NYC at a fintech startup, then came back to the Bay because this is home."
        }
      },
      {
        name: "Alex Reeves",
        city: "San Francisco", state: "CA",
        affinity_score: 60,
        affinity_reasoning: "Tech founder, engaged with AI regulation, pro-growth",
        admin_summary: "AI startup CEO, cares about tech regulation, SF resident.",
        essays: {
          why_join: "I run an AI startup in SF and the regulatory environment is getting crazy. SB 1047 almost killed us. I want to be connected to people who understand that tech creates jobs and we need sensible regulation, not knee-jerk bans.",
          civic_issues: "Tech regulation and keeping San Francisco competitive. We're losing startups to Miami and Austin because the city makes it impossible to operate here.",
          most_broken: "The city's relationship with tech. They tax us, regulate us, blame us for everything, then wonder why companies leave. We create 40% of the city's tax revenue.",
          influential_leader: "Scott Wiener. He understands that you can be progressive AND pro-growth. His tech regulation approach is actually thoughtful.",
          grew_up: "Born in Portland, Oregon. Moved to SF for college at USF and fell in love with the city. Started my first company in a garage in the Mission. Never left."
        }
      },
      {
        name: "Maria Gonzalez",
        city: "Oakland", state: "CA",
        affinity_score: 48,
        affinity_reasoning: "Passionate parent, education-focused, frustrated with city priorities",
        admin_summary: "Oakland parent, angry about school cuts, practical reformer.",
        essays: {
          why_join: "I'm a single mom in Oakland and my kids' school just lost 4 teachers because of budget cuts. Meanwhile they approved 3 luxury condo projects down the street. Nobody is looking out for our kids.",
          civic_issues: "Education funding and how the city spends money. My kids deserve teachers and working bathrooms, not another condo nobody can afford.",
          most_broken: "Oakland schools. My daughter's class has 35 kids and one teacher who's about to quit. The school board spent months renaming schools instead of fixing them.",
          civic_anger_story: "I went to a school board meeting to ask about the teacher shortage and they spent the first 90 minutes on a naming committee report. I left in tears. Nobody cares about our kids.",
          influential_leader: "London Breed. At least she's trying to actually run a city instead of just posturing. She fights for real results even when it's unpopular.",
          grew_up: "Born and raised in East Oakland. My parents immigrated from Mexico. This is my home and I'm not leaving."
        }
      },
      {
        name: "David Kim",
        city: "San Francisco", state: "CA",
        affinity_score: 55,
        affinity_reasoning: "Strong public safety focus, pragmatic moderate, admires Brooke Jenkins",
        admin_summary: "SF resident, hit-and-run victim, public safety advocate.",
        essays: {
          why_join: "My car was hit by a repeat offender who had been arrested 8 times and released every time. The DA's office dropped charges. I want to connect with people who think this is insane.",
          civic_issues: "Public safety and criminal justice. Repeat offenders keep getting released. My neighborhood has had 3 car break-ins this month alone.",
          most_broken: "The revolving door of the criminal justice system. People get arrested and released the same day. There are zero consequences.",
          influential_leader: "Brooke Jenkins. She actually prosecutes cases instead of making excuses. After Boudin, we needed someone who believes in accountability.",
          grew_up: "Grew up in the Sunset District, went to Lowell High School, studied at SFSU. I've lived in the same neighborhood my whole life. Sunset kid through and through."
        }
      },
      {
        name: "Linda Nakamura",
        city: "Sacramento", state: "CA",
        affinity_score: 42,
        affinity_reasoning: "Transit-focused commuter, housing cost concerns, moderate",
        admin_summary: "Sacramento commuter, transit advocate, housing cost frustrated.",
        essays: {
          why_join: "I commute from Sacramento to Oakland 3 days a week and I see both cities failing at the same things. Housing costs pushed me out of the Bay Area and the commute is brutal. I want to help fix this.",
          civic_issues: "Regional transit and housing costs. The Bay Area and Sacramento need to work together on high-speed rail and housing production.",
          most_broken: "The Capitol Corridor train. It takes 2+ hours from Sacramento to Oakland because the tracks are shared with freight. They've been talking about dedicated passenger rail for 20 years.",
          influential_leader: "Phil Ting. His housing legislation actually recognizes that the housing crisis is regional, not just an SF problem. We need more state-level solutions.",
          grew_up: "Raised in San Jose by Japanese-American parents. Lived in Oakland for 15 years, loved it, but got priced out to Sacramento in 2022 when our rent went up 40%."
        }
      },
      {
        name: "Marcus Johnson",
        city: "San Jose", state: "CA",
        affinity_score: 38,
        affinity_reasoning: "Small business owner, frustrated with regulations, pragmatic",
        admin_summary: "San Jose restaurant owner, permit frustration, community builder.",
        essays: {
          why_join: "I own two restaurants in downtown San Jose and the city makes it almost impossible to run a business. It took me 9 months to get a patio permit during COVID when every other city was approving them in days.",
          civic_issues: "Small business regulation and downtown revitalization. San Jose's downtown is dead after 6pm and the city keeps adding requirements that make it harder to stay open.",
          most_broken: "The permit process for small businesses. I had to hire a $15,000 consultant just to navigate the city bureaucracy for my second location. That money should have gone to hiring staff.",
          influential_leader: "Matt Mahan. He actually listens to business owners and understands we need less red tape, not more. First mayor in years who gets it.",
          grew_up: "Born in East Palo Alto, grew up watching my dad work two jobs. Moved to San Jose after college at San Jose State. Built my first restaurant from scratch with savings and a small SBA loan."
        }
      },
      {
        name: "Priya Patel",
        city: "Palo Alto", state: "CA",
        affinity_score: 65,
        affinity_reasoning: "Healthcare policy wonk, Stanford-connected, data-driven reformer",
        admin_summary: "Stanford health policy researcher, evidence-based, housing reformer.",
        essays: {
          why_join: "I research health policy at Stanford and I'm tired of seeing policy decisions made based on ideology instead of evidence. The Bay Area has some of the best researchers in the world and nobody listens to them.",
          civic_issues: "Healthcare access and housing. They're more connected than people realize. When people can't afford housing, they can't access preventive care, and ER visits skyrocket.",
          most_broken: "Palo Alto's housing policy. We have some of the most expensive land in the world and we restrict building to single-family homes. The hypocrisy of progressive NIMBYs here is staggering.",
          influential_leader: "Ro Khanna. He bridges the tech-policy gap and actually uses data to make arguments instead of ideology. We need more evidence-based policymakers.",
          grew_up: "Born in Mumbai, India. Came to the US for grad school at Stanford on a fellowship. Fell in love with the Bay Area's mix of intellect and activism, and decided to stay and build a career here."
        }
      },
      {
        name: "Tom Fitzgerald",
        city: "San Francisco", state: "CA",
        affinity_score: 50,
        affinity_reasoning: "Retired firefighter, neighborhood-focused, pragmatic Democrat",
        admin_summary: "Retired SFFD, public safety + neighborhood quality of life focused.",
        essays: {
          why_join: "I'm a retired SF firefighter and I've watched this city change for 30 years. Some changes are great, some are terrible. I want to connect with people who care about making it work for regular folks, not just the wealthy or the activists.",
          civic_issues: "Public safety, homelessness, and keeping neighborhoods livable. After 28 years responding to emergencies, I've seen what works and what doesn't.",
          most_broken: "The city's response to homelessness. We spend $1.1 billion a year and the problem gets worse. As a firefighter, I responded to tent fires, overdoses, and medical emergencies in encampments every shift.",
          influential_leader: "Dianne Feinstein. Say what you want about her politics, she actually ran the city. She made tough calls and didn't hide behind process.",
          grew_up: "Third generation San Franciscan. Grew up in the Richmond, raised my kids in the Sunset. This city is in my blood."
        }
      },
      {
        name: "Rachel Nguyen",
        city: "Berkeley", state: "CA",
        affinity_score: 45,
        affinity_reasoning: "Environmental planner, transit-oriented development advocate",
        admin_summary: "Berkeley urban planner, TOD advocate, practical environmentalist.",
        essays: {
          why_join: "I'm an urban planner in Berkeley and I'm frustrated that the environmental movement has become anti-housing. You can't call yourself an environmentalist and then block apartments near BART stations. Sprawl is the real climate killer.",
          civic_issues: "Climate-smart land use and transit-oriented development. We need to build dense housing near transit instead of forcing people into car-dependent suburbs.",
          most_broken: "Berkeley's land use politics. The city council spends months debating whether a 4-story building near a BART station will 'change the character of the neighborhood.' Meanwhile people commute 2 hours by car from Tracy.",
          influential_leader: "Buffy Wicks. She actually understands that housing IS climate policy. Her work on AB 2011 was brilliant - using labor peace agreements to get union support for housing.",
          grew_up: "Grew up in Fresno in the Central Valley sprawl. Saw firsthand how car-dependent design destroys communities. Moved to the Bay for Cal and became passionate about urban planning."
        }
      },
      {
        name: "Kevin Okafor",
        city: "San Francisco", state: "CA",
        affinity_score: 58,
        affinity_reasoning: "Immigrant entrepreneur, education reformer, school choice advocate",
        admin_summary: "Nigerian immigrant, charter school parent, tech worker, education reformer.",
        essays: {
          why_join: "I immigrated from Nigeria 12 years ago and built a career in tech. My kids go to a charter school in SF because the public schools in our neighborhood are failing. I want to fight for every kid to have the opportunities my kids have.",
          civic_issues: "Education quality and school choice. Parents should be able to send their kids to the best school, not just the one assigned by zip code. Also immigration reform - the visa system is broken for skilled workers.",
          most_broken: "SFUSD. They closed schools while enrollment was dropping instead of making schools better so families would stay. Now families with means go private or charter, and the kids who can't afford it get stuck.",
          influential_leader: "Michael Tubbs. His work in Stockton on guaranteed basic income was bold and evidence-based. We need more politicians willing to try new things.",
          grew_up: "Born in Lagos, Nigeria. Came to the US for my master's at Georgia Tech on a student visa. Moved to SF in 2016 for a job at Stripe. This country gave me opportunity and I want to give back."
        }
      }
    ]

    begin
      task_start = Time.current
      log.call "═" * 60
      log.call "▶ GENERATE TEST APPLICANTS"
      log.call "  Log file: #{log_path}"
      log.call "  Batch suffix: #{suffix}"
      log.call "  Count: #{applicants.size}"
      log.call "═" * 60

      created_users = []

      applicants.each_with_index do |data, index|
        first = data[:name].split.first.downcase
        last = data[:name].split.last.downcase
        email = "#{first}-#{last}-#{suffix}@garryslist.org"

        log.call ""
        log.call "─" * 60
        log.call "  → [#{index + 1}/#{applicants.size}] #{data[:name]} <#{email}>"

        # Create user
        user = User.create!(
          name: data[:name],
          email_address: email,
          password: "testpassword123",
          accepted_tos_at: Time.current,
          city: data[:city],
          state: data[:state]
        )
        log.call "    ✓ User created (id: #{user.id})"

        # Create membership with essays
        essays = data[:essays]
        membership = Membership.create!(
          user: user,
          status: "applied",
          membership_type: "standard",
          location: "#{data[:city]}, #{data[:state]}",
          civic_issues: essays[:civic_issues],
          civic_issues_selected: extract_issues(essays[:civic_issues]),
          civic_engagement_selected: ["Voted in local elections"],
          why_join: essays[:why_join],
          grew_up: essays[:grew_up] || "Grew up in California and moved to #{data[:city]} for work. Lived here long enough to see the good and the bad, and I'm committed to making this place better for the next generation.",
          civic_anger_story: essays[:civic_anger_story] || "I went to a city council meeting about a local issue and was shocked by how dysfunctional the process was. People talked past each other for hours and nothing got decided. That's when I realized I needed to get more involved.",
          most_broken: essays[:most_broken],
          influential_leader: essays[:influential_leader],
          applied_at: rand(1..14).days.ago,
          current_step: 5
        )
        log.call "    ✓ Membership created (id: #{membership.id}, status: applied)"

        # Create screening
        screening = ApplicantScreening.create!(
          user: user,
          screening_status: "completed",
          affinity_score: data[:affinity_score],
          affinity_reasoning: data[:affinity_reasoning],
          admin_summary: data[:admin_summary],
          screened_at: rand(1..10).days.ago,
          profile_snapshot: {}
        )
        log.call "    ✓ Screening created (id: #{screening.id}, score: #{data[:affinity_score]})"

        # Queue welcome email generation
        user_email = UserEmail.create!(user: user, email_type: "welcome", status: "generating")
        WelcomeEmailGenerationJob.perform_later(user.id)
        log.call "    ✓ Welcome email queued (email id: #{user_email.id})"

        created_users << { name: data[:name], email: email, user_id: user.id, membership_id: membership.id }
      end

      total_duration = (Time.current - task_start).round(1)
      log.call ""
      log.call "═" * 60
      log.call "✓ GENERATE TEST APPLICANTS COMPLETE (#{total_duration}s)"
      log.call ""
      log.call "  Created #{created_users.size} test applicants:"
      created_users.each do |u|
        log.call "    #{u[:name].ljust(20)} #{u[:email].ljust(45)} user:#{u[:user_id]} membership:#{u[:membership_id]}"
      end
      log.call ""
      log.call "  All emails go to: garryslist.org wildcard forwarder"
      log.call "  Welcome emails are queued — run workers to generate them."
      log.call "═" * 60

    rescue => e
      log.call "✗ FATAL: #{e.class}: #{e.message}"
      log.call e.backtrace.first(5).join("\n")
      raise
    ensure
      log_file.close
    end
  end

  desc "Delete all test applicants created by generate task (matches *@garryslist.org pattern)"
  task cleanup: :environment do
    users = User.where("email_address LIKE ?", "%-%-______@garryslist.org")
    count = users.count
    if count == 0
      puts "No test applicants found."
    else
      puts "Found #{count} test applicants to delete:"
      users.each { |u| puts "  #{u.name} <#{u.email_address}>" }
      users.destroy_all
      puts "✓ Deleted #{count} test applicants and all associated records."
    end
  end
end

def extract_issues(civic_issues_text)
  all_issues = [
    "Housing", "Public Safety", "Education", "Transportation",
    "Homelessness", "Environment", "Economy", "Healthcare"
  ]
  return [] unless civic_issues_text
  all_issues.select { |issue| civic_issues_text.downcase.include?(issue.downcase) }
end
