import type { SessionLandingStatus } from "../api-git";
import { landingPills } from "../landing-pills";

/**
 * Diff 栏里的落地状态胶囊：提交、合入 main、推送、部署。
 * 没有分支、非 git 会话或状态还读不到时不占位。
 */
export function LandingPills({ status }: { status?: SessionLandingStatus | null }) {
  const pills = landingPills(status);
  if (pills.length === 0) return null;
  return (
    <span className="landing-pills" aria-label="落地状态">
      {pills.map((pill) => (
        <span
          key={pill.key}
          className="landing-pill"
          data-state={pill.state}
          title={pill.title}
        >
          {pill.label}
        </span>
      ))}
    </span>
  );
}
