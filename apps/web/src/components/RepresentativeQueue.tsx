import { DataTable } from './DataTable';
import { isRouteCode, orderPath, projectPath } from '../lib/project-route';
import { QueueRowExtras } from './QueueRowExtras';
import { queueCapNote, queueRowKey, queueRowTitle } from '../lib/representative-queue';
import type { RepresentativeQueue } from '../lib/representative-queue';
import { noteStyle, tdStyle, thStyle } from '../lib/ui';

/**
 * UI batch E (F-23): 「代表者の対応待ち」 across every project, on the first
 * screen after login. P1 R25: each row is a link to the order's own screen
 * (/p/{案件}/o/{発注}) — Ctrl+click opens it in a new tab; the work is recorded there.
 */
export function RepresentativeQueuePanel({
  queue,
  currentProjectId,
  now = new Date()
}: {
  queue: RepresentativeQueue;
  currentProjectId: string | null;
  now?: Date | undefined;
}) {
  const capNote = queueCapNote(queue);
  const notes = [
    queue.unreadProjects.length > 0 ? `読み込めなかった案件: ${queue.unreadProjects.join('、')}。` : null,
    queue.skippedProjects > 0 ? `案件が多いため、ほかの${queue.skippedProjects}件は表示していません（各案件の画面で確認してください）。` : null
  ].filter((note): note is string => note !== null);
  return (
    <div>
      {/* L-B: the cut is said before the list, where it cannot be missed. */}
      {capNote ? <p style={noteStyle} role="status">{capNote}</p> : null}
      {queue.listError ? (
        // Review M1: a failed read is never 「ありません」 (DESIGN_RULES §10).
        <p style={noteStyle}>{`案件の一覧を読み込めなかったため、代表者の対応待ちを表示できません（${queue.listError}）。`}</p>
      ) : queue.tasks.length === 0 ? (
        <p style={noteStyle}>代表者の対応待ちはありません。</p>
      ) : (
        <DataTable caption="代表者の対応待ち（全案件）" captionHidden>
          <thead>
            <tr>
              <th scope="col" style={thStyle}>案件</th>
              <th scope="col" style={thStyle}>発注コード</th>
              <th scope="col" style={thStyle}>代表者がやること</th>
              <th scope="col" style={thStyle}>開く</th>
            </tr>
          </thead>
          <tbody>
            {queue.tasks.map((task) => (
              <tr key={queueRowKey(task)}>
                <td style={tdStyle}>{task.projectLabel}</td>
                <td style={tdStyle} translate="no">{task.orderCode}</td>
                <td style={tdStyle}>
                  {queueRowTitle(task)}
                  <QueueRowExtras task={task} now={now} />
                </td>
                <td style={tdStyle}>
                  {task.projectId === currentProjectId ? (
                    <span style={noteStyle}>この案件です（下に表示）</span>
                  ) : (
                    <a
                      className="dash-next-link"
                      href={isRouteCode(task.orderCode) ? orderPath(task.projectCode, task.orderCode) : projectPath(task.projectCode)}
                    >
                      {`${task.orderCode} を開く`}
                    </a>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </DataTable>
      )}
      {notes.map((note) => (
        <p key={note} style={noteStyle}>{note}</p>
      ))}
    </div>
  );
}
