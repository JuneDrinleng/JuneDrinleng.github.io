import { ArrowRight, ArrowUpRight } from "lucide-react";
import { Link } from "react-router";
import { useLanguage } from "../contexts/LanguageContext";
import type { Post } from "../utils/posts";

interface KnowledgeEditionProps {
  posts: Post[];
  topics: [string, number][];
  formatDate: (date: string) => string;
  formatExcerpt: (markdown: string) => string;
  onSelectTopic: (topic: string) => void;
  onOpenIndex: () => void;
}

export default function KnowledgeEdition({
  posts,
  topics,
  formatDate,
  formatExcerpt,
  onSelectTopic,
  onOpenIndex,
}: KnowledgeEditionProps) {
  const { t } = useLanguage();
  const [lead, ...otherPosts] = posts;
  if (!lead) return null;

  const recent = otherPosts.slice(0, 4);
  const furtherReading = otherPosts.slice(4, 7);

  return (
    <>
      <div className="edition-columns">
        <article className="edition-lead">
          <div className="edition-section-label">{t("头版主稿", "Lead story")}</div>
          <h2 className="edition-lead-title">
            <Link to={`/blog/${lead.slug}`}>{lead.metadata.title}</Link>
          </h2>
          <p className="edition-meta">
            <time>{formatDate(lead.metadata.date)}</time>
            <span>{t(`${lead.readingTimeMin} 分钟阅读`, `${lead.readingTimeMin} min read`)}</span>
          </p>
          <p className="edition-deck">{formatExcerpt(lead.excerpt)}</p>
          <Link to={`/blog/${lead.slug}`} className="edition-text-link">
            {t("阅读全文", "Read the story")} <ArrowUpRight size={16} aria-hidden="true" />
          </Link>
        </article>

        {recent.length > 0 && (
          <section className="edition-briefs">
            <h2 className="edition-section-label">{t("最新笔记", "Latest notes")}</h2>
            <ul className="edition-brief-list">
              {recent.map((post) => (
                <li key={post.slug}>
                  <time className="edition-meta">{formatDate(post.metadata.date)}</time>
                  <h3><Link to={`/blog/${post.slug}`}>{post.metadata.title}</Link></h3>
                </li>
              ))}
            </ul>
          </section>
        )}

        <section className="edition-topics">
          <h2 className="edition-section-label">{t("主题索引", "Topics")}</h2>
          <ul className="edition-topic-list">
            {topics.slice(0, 6).map(([tag, count]) => (
              <li key={tag}>
                <button type="button" onClick={() => onSelectTopic(tag)}>
                  <span>{tag}</span><span className="edition-meta">{count}</span>
                </button>
              </li>
            ))}
          </ul>
          <button type="button" className="edition-text-link" onClick={onOpenIndex}>
            {t("浏览全部笔记", "Browse the index")} <ArrowRight size={16} aria-hidden="true" />
          </button>
        </section>
      </div>

      {furtherReading.length > 0 && (
        <section className="edition-more">
          <h2 className="edition-section-label">{t("延伸阅读", "More to read")}</h2>
          <div className="edition-more-grid">
            {furtherReading.map((post) => (
              <article key={post.slug}>
                <time className="edition-meta">{formatDate(post.metadata.date)}</time>
                <h3><Link to={`/blog/${post.slug}`}>{post.metadata.title}</Link></h3>
                <p className="edition-card-excerpt">{formatExcerpt(post.excerpt)}</p>
              </article>
            ))}
          </div>
        </section>
      )}
    </>
  );
}
