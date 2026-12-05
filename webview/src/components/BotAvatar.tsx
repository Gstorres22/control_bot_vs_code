import React, { useId } from 'react';
import type {
  AvatarLookDirection,
  BotAvatarPreset,
  BotRuntimeState,
} from '@shared/types';

export const AVATAR_PRESET_LABELS: Record<BotAvatarPreset, string> = {
  'grok-orb': 'Cloud Blob',
  'cyber-visor': 'Clover Blob',
  'neon-fox': 'Star Blob',
  'pixel-core': 'Pebble Blob',
  'astro-bot': 'Egg Blob',
};

export const BLOB_DEFAULT_COLORS: Record<BotAvatarPreset, string> = {
  'grok-orb': '#ff6b1a',
  'cyber-visor': '#ff2d4b',
  'neon-fox': '#16c964',
  'pixel-core': '#b87a3d',
  'astro-bot': '#ff3b5c',
};

export interface BotAvatarProps {
  preset: BotAvatarPreset;
  accentColor: string;
  state: BotRuntimeState;
  lookDirection?: AvatarLookDirection;
  size?: number;
  label?: string;
  showStateBadge?: boolean;
}

function getEffectiveBodyColor(
  preset: BotAvatarPreset,
  state: BotRuntimeState,
  accentColor: string,
): string {
  const base = accentColor || BLOB_DEFAULT_COLORS[preset];
  if (state === 'stopped') {
    return base;
  }
  return base;
}

function getRingColor(state: BotRuntimeState, accentColor: string): string {
  switch (state) {
    case 'waiting_input':
      return '#f59e0b';
    case 'error':
      return '#f43f5e';
    case 'handoff':
      return '#c084fc';
    default:
      return accentColor || '#ff6b1a';
  }
}

function getHeadTransform(
  state: BotRuntimeState,
  lookDirection: AvatarLookDirection,
): string | undefined {
  if (state === 'handoff') {
    if (lookDirection === 'right') {
      return 'translate(2.5px, 0px) rotate(6deg)';
    }
    if (lookDirection === 'left') {
      return 'translate(-2.5px, 0px) rotate(-6deg)';
    }
  }
  if (lookDirection === 'right') {
    return 'translate(1.5px, 0px) rotate(3deg)';
  }
  if (lookDirection === 'left') {
    return 'translate(-1.5px, 0px) rotate(-3deg)';
  }
  return undefined;
}

function getEyeOffsetX(
  state: BotRuntimeState,
  lookDirection: AvatarLookDirection,
): number {
  if (state === 'stopped' || state === 'error') {
    return 0;
  }
  if (lookDirection === 'right') {
    return state === 'handoff' ? 4.8 : 3;
  }
  if (lookDirection === 'left') {
    return state === 'handoff' ? -4.8 : -3;
  }
  return 0;
}

export const BotAvatar: React.FC<BotAvatarProps> = ({
  preset,
  accentColor,
  state,
  lookDirection = 'center',
  size = 44,
  label,
  showStateBadge = true,
}) => {
  const uid = useId().replace(/:/g, '');
  const bodyColor = getEffectiveBodyColor(preset, state, accentColor);
  const ringColor = getRingColor(state, bodyColor);
  const eyeShiftX = getEyeOffsetX(state, lookDirection);
  const headTransform = getHeadTransform(state, lookDirection);

  const glossId = `blob-gloss-${uid}`;
  const glowId = `blob-glow-${uid}`;

  // Playful tilted pill eyes inspired directly by organic Grok blob characters
  const renderEyes = (cx: number, cy: number, tiltDeg = -22, spread = 6.2) => {
    const leftX = cx - spread;
    const rightX = cx + spread;

    if (state === 'stopped') {
      return (
        <g transform={`rotate(${tiltDeg * 0.4} ${cx} ${cy})`} opacity="0.82">
          <line
            x1={leftX - 3.6}
            y1={cy}
            x2={leftX + 3.6}
            y2={cy}
            stroke="#121215"
            strokeWidth="3"
            strokeLinecap="round"
          />
          <line
            x1={rightX - 3.6}
            y1={cy}
            x2={rightX + 3.6}
            y2={cy}
            stroke="#121215"
            strokeWidth="3"
            strokeLinecap="round"
          />
        </g>
      );
    }

    if (state === 'error') {
      return (
        <g transform={`rotate(${tiltDeg * 0.35} ${cx} ${cy})`}>
          <path
            d={`M ${leftX - 3.2} ${cy - 3.2} L ${leftX + 3.2} ${cy + 3.2} M ${leftX + 3.2} ${cy - 3.2} L ${leftX - 3.2} ${cy + 3.2}`}
            stroke="#121215"
            strokeWidth="3"
            strokeLinecap="round"
          />
          <path
            d={`M ${rightX - 3.2} ${cy - 3.2} L ${rightX + 3.2} ${cy + 3.2} M ${rightX + 3.2} ${cy - 3.2} L ${rightX - 3.2} ${cy + 3.2}`}
            stroke="#121215"
            strokeWidth="3"
            strokeLinecap="round"
          />
        </g>
      );
    }

    const eyeH =
      state === 'working'
        ? 9.2
        : state === 'waiting_input'
          ? 12.6
          : state === 'handoff'
            ? 11.4
            : 11.2;
    const eyeW = state === 'waiting_input' ? 5.6 : 4.8;

    return (
      <g
        className="bot-avatar-eyes"
        style={{ transform: `translateX(${eyeShiftX}px)` }}
      >
        <g className="bot-avatar-pupils">
          <g
            className="bot-avatar-eye-lid"
            transform={`rotate(${tiltDeg} ${cx} ${cy})`}
          >
            <rect
              x={leftX - eyeW / 2}
              y={cy - eyeH / 2}
              width={eyeW}
              height={eyeH}
              rx={eyeW / 2}
              fill="#121215"
            />
            <rect
              x={rightX - eyeW / 2}
              y={cy - eyeH / 2}
              width={eyeW}
              height={eyeH}
              rx={eyeW / 2}
              fill="#121215"
            />
            {state === 'waiting_input' && (
              <>
                <circle cx={leftX - 0.6} cy={cy - 2.4} r="1.2" fill="#ffffff" opacity="0.85" />
                <circle cx={rightX - 0.6} cy={cy - 2.4} r="1.2" fill="#ffffff" opacity="0.85" />
              </>
            )}
          </g>
        </g>
      </g>
    );
  };

  const renderBlobSilhouette = () => {
    switch (preset) {
      case 'grok-orb':
        // Fluffy organic cloud-blob (like Sexta-feira in mockup)
        return (
          <>
            <path
              d="M 24 59 C 13 59 11 47 16 39 C 12 28 21 16 34 18 C 43 13 58 17 61 28 C 70 32 70 48 61 55 C 58 63 45 64 38 61 C 33 63 27 62 24 59 Z"
              fill={bodyColor}
            />
            <path
              d="M 24 59 C 13 59 11 47 16 39 C 12 28 21 16 34 18 C 43 13 58 17 61 28 C 70 32 70 48 61 55 C 58 63 45 64 38 61 C 33 63 27 62 24 59 Z"
              fill={`url(#${glossId})`}
            />
            {renderEyes(45, 36, -24, 6.2)}
          </>
        );

      case 'cyber-visor':
        // Plump twin-lobe clover/peanut blob (like Finn in mockup)
        return (
          <>
            <path
              d="M 22 46 C 14 40 16 24 28 22 C 35 15 51 16 56 26 C 66 28 69 44 60 53 C 58 63 43 65 36 59 C 26 63 16 55 22 46 Z"
              fill={bodyColor}
            />
            <path
              d="M 22 46 C 14 40 16 24 28 22 C 35 15 51 16 56 26 C 66 28 69 44 60 53 C 58 63 43 65 36 59 C 26 63 16 55 22 46 Z"
              fill={`url(#${glossId})`}
            />
            {renderEyes(43, 37, -26, 6)}
          </>
        );

      case 'neon-fox':
        // Bouncy rounded 6-lobe star/splat blob (like Karen in mockup)
        return (
          <>
            <path
              d="M 40 13 C 46 13 48 21 53 23 C 59 25 65 21 67 27 C 69 33 62 38 63 43 C 64 49 70 54 66 59 C 61 64 54 59 48 61 C 43 63 40 69 34 67 C 28 66 29 58 24 56 C 18 53 12 56 11 49 C 10 43 17 39 17 33 C 17 27 12 22 17 18 C 22 14 28 20 33 18 C 37 16 36 13 40 13 Z"
              fill={bodyColor}
            />
            <path
              d="M 40 13 C 46 13 48 21 53 23 C 59 25 65 21 67 27 C 69 33 62 38 63 43 C 64 49 70 54 66 59 C 61 64 54 59 48 61 C 43 63 40 69 34 67 C 28 66 29 58 24 56 C 18 53 12 56 11 49 C 10 43 17 39 17 33 C 17 27 12 22 17 18 C 22 14 28 20 33 18 C 37 16 36 13 40 13 Z"
              fill={`url(#${glossId})`}
            />
            {renderEyes(43, 39, -18, 6)}
          </>
        );

      case 'pixel-core':
        // Smooth round pebble/orb blob (like Mary in mockup)
        return (
          <>
            <circle cx="40" cy="41" r="25" fill={bodyColor} />
            <circle cx="40" cy="41" r="25" fill={`url(#${glossId})`} />
            {renderEyes(46, 35, -24, 5.8)}
          </>
        );

      case 'astro-bot':
        // Cute organic teardrop / egg-blob (like dr eggbot in mockup)
        return (
          <>
            <path
              d="M 33 15 C 45 14 63 26 64 43 C 65 57 53 66 39 65 C 24 64 15 53 17 39 C 19 25 23 16 33 15 Z"
              fill={bodyColor}
            />
            <path
              d="M 33 15 C 45 14 63 26 64 43 C 65 57 53 66 39 65 C 24 64 15 53 17 39 C 19 25 23 16 33 15 Z"
              fill={`url(#${glossId})`}
            />
            {renderEyes(45, 36, -24, 5.8)}
          </>
        );
    }
  };

  return (
    <span
      className={`bot-avatar-root state-${state}`}
      style={{ width: size, height: size }}
      role="img"
      aria-label={label ?? `Avatar ${AVATAR_PRESET_LABELS[preset]} (${state})`}
    >
      <svg
        className="bot-avatar-svg"
        width={size}
        height={size}
        viewBox="0 0 80 80"
        xmlns="http://www.w3.org/2000/svg"
      >
        <defs>
          <linearGradient id={glossId} x1="20%" y1="10%" x2="80%" y2="90%">
            <stop offset="0%" stopColor="#ffffff" stopOpacity="0.22" />
            <stop offset="45%" stopColor="#ffffff" stopOpacity="0" />
            <stop offset="100%" stopColor="#000000" stopOpacity="0.18" />
          </linearGradient>
          <filter id={glowId} x="-35%" y="-35%" width="170%" height="170%">
            <feGaussianBlur stdDeviation="2.4" result="blur" />
            <feMerge>
              <feMergeNode in="blur" />
              <feMergeNode in="SourceGraphic" />
            </feMerge>
          </filter>
        </defs>

        {/* Subtle Reactive Ring for Working / Waiting / Handoff / Error */}
        {(state === 'working' || state === 'waiting_input' || state === 'handoff' || state === 'error') && (
          <circle
            className="bot-avatar-halo"
            cx="40"
            cy="41"
            r="35.5"
            fill="none"
            stroke={ringColor}
            strokeWidth={state === 'working' || state === 'handoff' ? '2.2' : '2'}
            strokeDasharray={state === 'working' ? '8 6' : state === 'handoff' ? '12 5' : 'none'}
            opacity="0.82"
          />
        )}

        {/* Animated Organic Blob Body */}
        <g className="bot-avatar-body" style={headTransform ? { transform: headTransform } : undefined}>
          {renderBlobSilhouette()}
        </g>

        {/* Working Orbital Spark */}
        {state === 'working' && (
          <g className="bot-avatar-orbit" filter={`url(#${glowId})`}>
            <circle cx="40" cy="6" r="3" fill="#ffffff" />
            <circle cx="74" cy="41" r="2.2" fill={bodyColor} />
          </g>
        )}

        {/* Waiting Input Attention Badge (?) at lower-right (inspired by Sexta-feira's star badge) */}
        {showStateBadge && state === 'waiting_input' && (
          <g className="bot-avatar-badge-pulse">
            <circle
              cx="63"
              cy="61"
              r="11"
              fill="#f59e0b"
              stroke="#111113"
              strokeWidth="2.6"
            />
            <text
              x="63"
              y="65.5"
              textAnchor="middle"
              fill="#111113"
              fontSize="13.5"
              fontWeight="800"
              fontFamily="system-ui, sans-serif"
            >
              ?
            </text>
          </g>
        )}

        {/* Handoff Directional Pulse Chevrons */}
        {state === 'handoff' && lookDirection === 'right' && (
          <g className="bot-handoff-chevrons-right" filter={`url(#${glowId})`}>
            <path
              d="M 67 34 L 73 41 L 67 48"
              fill="none"
              stroke="#e879f9"
              strokeWidth="2.6"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <path
              d="M 72.5 34 L 78.5 41 L 72.5 48"
              fill="none"
              stroke="#38bdf8"
              strokeWidth="2.4"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </g>
        )}

        {state === 'handoff' && lookDirection === 'left' && (
          <g className="bot-handoff-chevrons-left" filter={`url(#${glowId})`}>
            <path
              d="M 13 34 L 7 41 L 13 48"
              fill="none"
              stroke="#e879f9"
              strokeWidth="2.6"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <path
              d="M 7.5 34 L 1.5 41 L 7.5 48"
              fill="none"
              stroke="#38bdf8"
              strokeWidth="2.4"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </g>
        )}
      </svg>
    </span>
  );
};
