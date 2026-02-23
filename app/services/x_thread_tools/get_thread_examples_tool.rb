module XThreadTools
  class GetThreadExamplesTool < BaseTool
    def self.name
      "get_thread_examples"
    end

    def self.description
      "Load best-performing @garrytan thread examples for voice and structure reference. " \
      "Returns 4 real threads with full tweet text, engagement metrics, and archetype labels. " \
      "Call this when you want to study Garry's actual thread style before designing."
    end

    def self.input_schema
      {
        type: "object",
        properties: {},
        required: []
      }
    end

    # Hardcoded best-performing threads — historical constants that won't change.
    # These are the top threads from @garrytan's timeline, selected for variety
    # of archetype and high engagement.
    THREAD_EXAMPLES = [
      {
        archetype: "BOLD CLAIM + SHOCKING MATH",
        topic: "California wealth tax",
        likes: 17_000,
        retweets: 3_200,
        tweets: [
          "Larry and Sergey can't stay in CA since the wealth tax would confiscate 50% of their Alphabet shares over the next ten years.\n\nUnder ACA-11 wealth tax, someone like Larry Page (est $130B) would owe ~$6.5B/yr.\n\nForced selling that much Alphabet stock annually would crash it 🧵",
          "ACA-11 proposes 1.5% annual tax on worldwide net worth above $1B for California residents.\n\nThat's not income tax. It's a forced liquidation of productive assets every single year.",
          "The math is brutal: Page would need to sell ~$6.5B in Alphabet shares EVERY YEAR just to pay the tax.\n\nThat's more than the entire daily trading volume of GOOGL some days.",
          "And it cascades. The forced selling depresses the stock price. Which reduces market cap. Which triggers more selling from other billionaires also trying to pay their wealth tax.",
          "This is why every European country that tried wealth taxes repealed them. France. Sweden. The Netherlands. They all learned: wealth taxes don't raise revenue, they export wealth.",
          "The sponsors of ACA-11 know this. They don't care. The point isn't revenue — it's punishment.\n\nFull analysis: https://garryslist.org/posts/wealth-tax",
        ]
      },
      {
        archetype: "MYSTERY BOX",
        topic: "Mississippi reading literacy",
        likes: 23_000,
        retweets: 4_100,
        tweets: [
          "One state *increased* reading literacy scores while every other state went down.\n\nIt was the poorest state in the country.\n\nMississippi. 🧵",
          "In 2013, Mississippi passed the Literacy-Based Promotion Act. Third graders who couldn't read at grade level were held back.\n\nTeachers screamed. Parents protested. Media called it cruel.\n\nIt worked.",
          "Mississippi went from 49th in 4th-grade reading to 21st in a decade. The biggest gains came from Black students and low-income students — exactly the kids the critics said would be hurt most.\n\nFull story: https://garryslist.org/posts/mississippi-reading",
        ]
      },
      {
        archetype: "PHILOSOPHICAL FOUNDER TAKE",
        topic: "Bullshit jobs and startups",
        likes: 10_000,
        retweets: 1_800,
        tweets: [
          "Starting a company is probably the only way to escape bullshit jobs",
          "I don't mean hard jobs. I mean jobs where you spend 80% of your time in meetings about meetings, writing status reports about status reports, and performing work theater for managers who perform work theater for their managers.",
          "The median corporate employee spends 2-4 hours a day doing actual productive work. The rest is organizational overhead that exists to justify the org chart.",
          "At a startup, there's nowhere to hide. Every hour either moves the needle or it doesn't. There's no one to perform for — only customers who pay or don't.",
          "This is why ex-founders make the best employees too. They've tasted the difference between real work and theater. They can't go back.",
          "If you're reading this from a job where you feel like you're slowly dying inside — you're not crazy. The job might actually be bullshit.\n\nhttps://garryslist.org/posts/bullshit-jobs",
        ]
      },
      {
        archetype: "INSIDER ACCESS + PERSONAL STORY",
        topic: "YC batch 2008",
        likes: 6_500,
        retweets: 980,
        tweets: [
          "In 2008 I was in a YC batch with 20 companies. It was right after the financial crisis hit. Nobody was investing.",
          "PG told us: 'The good news is you're in the best position possible. You have no overhead. Your competitors are bloated and panicking. Build something people want and you'll win.'",
          "He was right. Dropbox, Heroku, and Stripe all came from crisis-era YC batches. When the world is falling apart, the builders who keep building own the recovery.",
          "I see the same pattern now. Everyone's panicking about AI. The founders who keep building through the noise are going to own the next decade.",
          "The YC motto 'Make something people want' has never been more relevant.\n\n2-4 companies per year at YC become generational companies. The question is whether you'll be one of them.",
        ]
      }
    ].freeze

    def call(_input)
      results = THREAD_EXAMPLES.map do |ex|
        tweet_text = ex[:tweets].each_with_index.map do |t, i|
          "  Tweet #{i + 1}: #{t}"
        end.join("\n")

        "---\nArchetype: #{ex[:archetype]}\nTopic: #{ex[:topic]}\n#{ex[:likes]} likes, #{ex[:retweets]} RTs\n#{tweet_text}"
      end

      "4 best-performing @garrytan thread examples:\n\n#{results.join("\n\n")}"
    end
  end
end
