/** A funnel stage as a badge in that stage's own colour. */
export default function StageBadge({ name, color }) {
  return <span className="tag fu-stage" style={{ background: color || '#5B6478' }}>{name}</span>;
}
