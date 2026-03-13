import React from 'react';

interface WelcomeEmailPreviewProps {
  editSubject: string;
  editBody: string;
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function bodyToPreviewHtml(body: string): string {
  if (!body) return '';
  let html = escapeHtml(body);
  html = html.replace(/\s*—\s*/g, ', ');
  html = html.replace(/(?<!\/)(?<!\w)garryslist\.org(\/\S*)?/g, (match) => `https://${match}`);
  html = html.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
  html = html.replace(/^(https?:\/\/\S+)$/gm, (url) =>
    `<a href="${escapeHtml(url)}" class="text-blue-600">${escapeHtml(url)}</a>`
  );
  html = html.replace(/(?<!href=")(?<!>)(https?:\/\/[^\s<]+)/g, (url) =>
    `<a href="${escapeHtml(url)}" class="text-blue-600">${escapeHtml(url)}</a>`
  );
  html = html.replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
  html = html.replace(/__([^_]+)__/g, '<u>$1</u>');
  html = html.replace(/\n\n/g, '<br><br>');
  html = html.replace(/\n/g, '<br>');
  return html;
}

export function WelcomeEmailPreview({ editSubject, editBody }: WelcomeEmailPreviewProps) {
  return (
    <div className="p-3 overflow-y-auto flex-1">
      {editSubject && (
        <div className="text-sm font-semibold mb-3 text-gray-800">
          {editSubject}
        </div>
      )}
      <div
        className="text-sm font-sans leading-normal text-gray-900 break-words"
        dangerouslySetInnerHTML={{ __html: bodyToPreviewHtml(editBody) }}
      />
    </div>
  );
}
