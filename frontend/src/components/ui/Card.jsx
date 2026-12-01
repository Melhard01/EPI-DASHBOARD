export default function Card({ title, actions, children, className = '', padded = true, as: Tag = 'section', ...props }) {
  return (
    <Tag className={`card-premium ${className}`} {...props}>
      {(title || actions) && (
        <header className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-3 sm:px-6 sm:py-5 sm:gap-4 bg-transparent">
          {title && <h2 className="text-base font-500 sm:text-lg text-fg">{title}</h2>}
          {actions}
        </header>
      )}
      <div className={padded ? 'p-4 sm:p-6 lg:p-7' : ''}>{children}</div>
    </Tag>
  );
}
