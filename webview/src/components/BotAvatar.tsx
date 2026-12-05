import React, { useId } from 'react';
import type {
  AvatarLookDirection,
  BotAvatarPreset,
  BotRuntimeState,
} from '@shared/types';

export const AVATAR_PRESET_LABELS: Record<BotAvatarPreset, string> = {
  'grok-orb': 'Grok Orb',
  'cyber-visor': 'Cyber Visor',
  'neon-fox': 'Neon Fox',
  'pixel-core': 'Pixel Core',
  'astro-bot': 'Astro Bot',
};

export interface BotAvatarProps {
  preset: BotAvatarPreset;
  accentColor: string;
  state: BotRuntimeState;
  lookDirection?: AvatarLookDirection;
  size?: number;
  label?: string;
}

function getEffectiveAccent(state: BotRuntimeState, accentColor: string): string {
  switch (state) {
    case 'waiting_input':
      return '#f59e0b';
    case 'error':
      return '#f43f5e';
    case 'stopped':
      return '#64748b';
    default:
      return accentColor || '#38bdf8';
  }
}

function getHeadTransform(
  state: BotRuntimeState,
  lookDirection: AvatarLookDirection,
): string | undefined {
  if (state === 'handoff') {
    if (lookDirection === 'right') {
      return 'translate(2.5px, 0px) rotate(5deg)';
    }
    if (lookDirection === 'left') {
      return 'translate(-2.5px, 0px) rotate(-5deg)';
    }
  }
  if (lookDirection === 'right') {
    return 'translate(1.5px, 0px) rotate(2.5deg)';
  }
  if (lookDirection === 'left') {
    return 'translate(-1.5px, 0px) rotate(-2.5deg)';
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
    return state === 'handoff' ? 5.2 : 3.4;
  }
  if (lookDirection === 'left') {
    return state === 'handoff' ? -5.2 : -3.4;
  }
  return 0;
}

export const BotAvatar: React.FC<BotAvatarProps> = ({
  preset,
  accentColor,
  state,
  lookDirection = 'center',
  size = 52,
  label,
}) => {
  const uid = useId().replace(/:/g, '');
  const activeColor = getEffectiveAccent(state, accentColor);
  const eyeShiftX = getEyeOffsetX(state, lookDirection);
  const headTransform = getHeadTransform(state, lookDirection);

  const bodyGradId = `body-grad-${uid}`;
  const visorGradId = `visor-grad-${uid}`;
  const haloGradId = `halo-grad-${uid}`;
  const glowFilterId = `glow-${uid}`;

  const renderEyes = (centerY: number, eyeSpread: number, isPixel = false) => {
    const leftX = 40 - eyeSpread;
    const rightX = 40 + eyeSpread;

    if (state === 'stopped') {
      return (
        <g className="bot-avatar-eyes" opacity="0.72">
          <line
            x1={leftX - 4.5}
            y1={centerY}
            x2={leftX + 4.5}
            y2={centerY}
            stroke="#94a3b8"
            strokeWidth="2.4"
            strokeLinecap="round"
          />
          <line
            x1={rightX - 4.5}
            y1={centerY}
            x2={rightX + 4.5}
            y2={centerY}
            stroke="#94a3b8"
            strokeWidth="2.4"
            strokeLinecap="round"
          />
        </g>
      );
    }

    if (state === 'error') {
      return (
        <g className="bot-avatar-eyes" filter={`url(#${glowFilterId})`}>
          <path
            d={`M ${leftX - 3.6} ${centerY - 3.6} L ${leftX + 3.6} ${centerY + 3.6} M ${leftX + 3.6} ${centerY - 3.6} L ${leftX - 3.6} ${centerY + 3.6}`}
            stroke="#fb7185"
            strokeWidth="2.5"
            strokeLinecap="round"
          />
          <path
            d={`M ${rightX - 3.6} ${centerY - 3.6} L ${rightX + 3.6} ${centerY + 3.6} M ${rightX + 3.6} ${centerY - 3.6} L ${rightX - 3.6} ${centerY + 3.6}`}
            stroke="#fb7185"
            strokeWidth="2.5"
            strokeLinecap="round"
          />
        </g>
      );
    }

    const eyeColor =
      state === 'waiting_input'
        ? '#fde68a'
        : state === 'handoff'
          ? '#f5d0fe'
          : '#f8fafc';
    const eyeGlowColor = state === 'handoff' ? '#c084fc' : activeColor;

    // Eye dimensions adapt to state: focused narrowed in working, widened in waiting_input
    const eyeH =
      state === 'working'
        ? 4.4
        : state === 'waiting_input'
          ? 9.4
          : state === 'handoff'
            ? 7.8
            : 7.4;
    const eyeW =
      state === 'working'
        ? 8.2
        : state === 'waiting_input'
          ? 7.8
          : 6.4;

    return (
      <g
        className="bot-avatar-eyes"
        style={{ transform: `translateX(${eyeShiftX}px)` }}
      >
        <g className="bot-avatar-pupils">
          <g className="bot-avatar-eye-lid" filter={`url(#${glowFilterId})`}>
            {isPixel ? (
              <>
                <rect
                  x={leftX - eyeW / 2}
                  y={centerY - eyeH / 2}
                  width={eyeW}
                  height={eyeH}
                  rx="1.2"
                  fill={eyeColor}
                  stroke={eyeGlowColor}
                  strokeWidth="0.9"
                />
                <rect
                  x={rightX - eyeW / 2}
                  y={centerY - eyeH / 2}
                  width={eyeW}
                  height={eyeH}
                  rx="1.2"
                  fill={eyeColor}
                  stroke={eyeGlowColor}
                  strokeWidth="0.9"
                />
              </>
            ) : (
              <>
                <rect
                  x={leftX - eyeW / 2}
                  y={centerY - eyeH / 2}
                  width={eyeW}
                  height={eyeH}
                  rx={eyeH / 2}
                  fill={eyeColor}
                  stroke={eyeGlowColor}
                  strokeWidth="1.1"
                />
                <rect
                  x={rightX - eyeW / 2}
                  y={centerY - eyeH / 2}
                  width={eyeW}
                  height={eyeH}
                  rx={eyeH / 2}
                  fill={eyeColor}
                  stroke={eyeGlowColor}
                  strokeWidth="1.1"
                />
                {state === 'waiting_input' && (
                  <>
                    <circle cx={leftX + 1.1} cy={centerY - 1.6} r="1.5" fill="#ffffff" />
                    <circle cx={rightX + 1.1} cy={centerY - 1.6} r="1.5" fill="#ffffff" />
                  </>
                )}
              </>
            )}
          </g>
        </g>
      </g>
    );
  };

  const renderWorkingTelemetry = (y: number) => {
    if (state !== 'working') {
      return null;
    }
    return (
      <g className="bot-avatar-sparks" opacity="0.95">
        <rect x="29" y={y} width="3" height="4.5" rx="1.2" fill={activeColor} />
        <rect x="34.5" y={y - 2} width="3" height="6.5" rx="1.2" fill="#e0f2fe" />
        <rect x="40" y={y - 0.5} width="3" height="5" rx="1.2" fill={activeColor} />
        <rect x="45.5" y={y - 2.5} width="3" height="7" rx="1.2" fill="#e0f2fe" />
        <rect x="51" y={y + 0.5} width="3" height="4" rx="1.2" fill={activeColor} />
      </g>
    );
  };

  const renderChassis = () => {
    switch (preset) {
      case 'grok-orb':
        return (
          <>
            {/* Signature Grok diagonal orbital slash */}
            <ellipse
              className="bot-avatar-orbit"
              cx="40"
              cy="41"
              rx="30"
              ry="11"
              transform="rotate(-24 40 41)"
              fill="none"
              stroke={state === 'handoff' ? '#c084fc' : activeColor}
              strokeWidth="1.9"
              strokeDasharray={state === 'working' ? '14 8' : 'none'}
              opacity={state === 'stopped' ? 0.35 : 0.78}
            />
            {/* Spherical Obsidian Core */}
            <circle
              cx="40"
              cy="41"
              r="22.5"
              fill={`url(#${bodyGradId})`}
              stroke={activeColor}
              strokeWidth="1.6"
              strokeOpacity="0.65"
            />
            {/* Inner Dark Visor Dome */}
            <ellipse cx="40" cy="41.5" rx="17" ry="11.5" fill={`url(#${visorGradId})`} />
            {/* Specular Glass Highlight */}
            <path
              d="M 27 29 Q 40 23 53 29"
              fill="none"
              stroke="rgba(255,255,255,0.22)"
              strokeWidth="2"
              strokeLinecap="round"
            />
            {renderEyes(41, 7.5)}
            {renderWorkingTelemetry(54.5)}
          </>
        );

      case 'cyber-visor':
        return (
          <>
            {/* Side Tech Fins */}
            <rect x="12" y="34" width="5" height="15" rx="2.5" fill="#1e293b" stroke={activeColor} strokeWidth="1.1" />
            <rect x="63" y="34" width="5" height="15" rx="2.5" fill="#1e293b" stroke={activeColor} strokeWidth="1.1" />
            {/* Angular Cyber Helmet */}
            <path
              d="M 22 22 L 58 22 L 64 31 L 62 54 L 51 62 L 29 62 L 18 54 L 16 31 Z"
              fill={`url(#${bodyGradId})`}
              stroke={activeColor}
              strokeWidth="1.5"
              strokeOpacity="0.7"
            />
            {/* Wraparound Neon Visor */}
            <rect
              x="20"
              y="32"
              width="40"
              height="16.5"
              rx="6"
              fill={`url(#${visorGradId})`}
              stroke={activeColor}
              strokeWidth="1.2"
              strokeOpacity="0.85"
            />
            {/* Top Crown Accent */}
            <line
              x1="31"
              y1="26"
              x2="49"
              y2="26"
              stroke={activeColor}
              strokeWidth="2"
              strokeLinecap="round"
              opacity="0.8"
            />
            {renderEyes(40.2, 8.2)}
            {renderWorkingTelemetry(53.5)}
          </>
        );

      case 'neon-fox':
        return (
          <>
            {/* Origami Fox Ears */}
            <polygon
              points="18,34 22,13 35,24"
              fill={`url(#${bodyGradId})`}
              stroke={activeColor}
              strokeWidth="1.5"
              strokeLinejoin="round"
            />
            <polygon
              points="62,34 58,13 45,24"
              fill={`url(#${bodyGradId})`}
              stroke={activeColor}
              strokeWidth="1.5"
              strokeLinejoin="round"
            />
            <polygon points="22.5,29 24.5,18.5 31.5,25" fill={activeColor} opacity="0.55" />
            <polygon points="57.5,29 55.5,18.5 48.5,25" fill={activeColor} opacity="0.55" />
            {/* Geometric Head */}
            <polygon
              points="18,34 28,23 52,23 62,34 57,53 40,63 23,53"
              fill={`url(#${bodyGradId})`}
              stroke={activeColor}
              strokeWidth="1.5"
              strokeLinejoin="round"
            />
            {/* Sleek Mask Visor */}
            <polygon
              points="22,36 40,33 58,36 53,48 40,51 27,48"
              fill={`url(#${visorGradId})`}
            />
            {/* Glowing Snout Diamond */}
            <polygon points="40,52.5 43,55.5 40,58.5 37,55.5" fill={activeColor} opacity="0.85" />
            {renderEyes(41.5, 7.6)}
            {renderWorkingTelemetry(63.5)}
          </>
        );

      case 'pixel-core':
        return (
          <>
            {/* Corner Energy Brackets */}
            <path
              d="M 15 26 L 15 19 L 22 19 M 58 19 L 65 19 L 65 26 M 15 55 L 15 62 L 22 62 M 58 62 L 65 62 L 65 55"
              fill="none"
              stroke={activeColor}
              strokeWidth="2"
              strokeLinecap="round"
              opacity="0.75"
            />
            {/* Crystal Cube Chassis */}
            <rect
              x="19"
              y="22"
              width="42"
              height="37"
              rx="7"
              fill={`url(#${bodyGradId})`}
              stroke={activeColor}
              strokeWidth="1.6"
              strokeOpacity="0.72"
            />
            {/* Inner LED Matrix Screen */}
            <rect
              x="24"
              y="28"
              width="32"
              height="24"
              rx="4"
              fill={`url(#${visorGradId})`}
              stroke="rgba(255,255,255,0.12)"
              strokeWidth="1"
            />
            {/* Subtle matrix dots */}
            <circle cx="28" cy="31" r="0.8" fill={activeColor} opacity="0.4" />
            <circle cx="52" cy="31" r="0.8" fill={activeColor} opacity="0.4" />
            {renderEyes(40, 7.4, true)}
            {renderWorkingTelemetry(53.5)}
          </>
        );

      case 'astro-bot':
        return (
          <>
            {/* Antenna Beacon */}
            <line x1="40" y1="12" x2="40" y2="21" stroke={activeColor} strokeWidth="2" strokeLinecap="round" />
            <circle
              cx="40"
              cy="10.5"
              r="3.2"
              fill={activeColor}
              filter={`url(#${glowFilterId})`}
            />
            {/* Explorer Helmet */}
            <rect
              x="17"
              y="20"
              width="46"
              height="39"
              rx="18"
              fill={`url(#${bodyGradId})`}
              stroke={activeColor}
              strokeWidth="1.6"
              strokeOpacity="0.75"
            />
            {/* Wide Curved Faceplate */}
            <rect
              x="22"
              y="27"
              width="36"
              height="24"
              rx="11"
              fill={`url(#${visorGradId})`}
              stroke="rgba(255,255,255,0.14)"
              strokeWidth="1"
            />
            {/* Collar Ring */}
            <rect
              x="27"
              y="59.5"
              width="26"
              height="4.5"
              rx="2.2"
              fill="#1e293b"
              stroke={activeColor}
              strokeWidth="1"
              strokeOpacity="0.55"
            />
            {renderEyes(39, 7.5)}
            {renderWorkingTelemetry(52.5)}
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
          <radialGradient id={haloGradId} cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor={state === 'handoff' ? '#c084fc' : activeColor} stopOpacity="0.5" />
            <stop offset="68%" stopColor={state === 'handoff' ? '#a855f7' : activeColor} stopOpacity="0.14" />
            <stop offset="100%" stopColor={activeColor} stopOpacity="0" />
          </radialGradient>
          <linearGradient id={bodyGradId} x1="15%" y1="10%" x2="85%" y2="95%">
            <stop offset="0%" stopColor="#263147" />
            <stop offset="52%" stopColor="#141b2a" />
            <stop offset="100%" stopColor="#090d16" />
          </linearGradient>
          <linearGradient id={visorGradId} x1="0%" y1="0%" x2="0%" y2="100%">
            <stop offset="0%" stopColor="#05080f" />
            <stop offset="100%" stopColor="#0f172a" />
          </linearGradient>
          <filter id={glowFilterId} x="-35%" y="-35%" width="170%" height="170%">
            <feGaussianBlur stdDeviation="2.1" result="blur" />
            <feMerge>
              <feMergeNode in="blur" />
              <feMergeNode in="SourceGraphic" />
            </feMerge>
          </filter>
        </defs>

        {/* Ambient State Halo */}
        <circle
          className="bot-avatar-halo"
          cx="40"
          cy="41"
          r="35"
          fill={`url(#${haloGradId})`}
          opacity={state === 'stopped' ? 0.12 : 0.72}
        />

        {/* Subtle Outer State Ring for Working / Waiting / Handoff / Error */}
        {(state === 'working' || state === 'waiting_input' || state === 'handoff' || state === 'error') && (
          <circle
            className="bot-avatar-halo"
            cx="40"
            cy="41"
            r="34"
            fill="none"
            stroke={state === 'handoff' ? '#c084fc' : activeColor}
            strokeWidth={state === 'working' || state === 'handoff' ? '1.6' : '1.4'}
            strokeDasharray={state === 'working' ? '6 5' : state === 'handoff' ? '10 4' : 'none'}
            opacity="0.72"
          />
        )}

        {/* Animated Head / Chassis Group */}
        <g className="bot-avatar-body" style={headTransform ? { transform: headTransform } : undefined}>
          {renderChassis()}
        </g>

        {/* Waiting Input Attention Badge (?) */}
        {state === 'waiting_input' && (
          <g className="bot-avatar-badge-pulse">
            <circle
              cx="64"
              cy="17"
              r="10.5"
              fill="#f59e0b"
              stroke="#090b10"
              strokeWidth="2.2"
            />
            <text
              x="64"
              y="21.5"
              textAnchor="middle"
              fill="#090b10"
              fontSize="13"
              fontWeight="800"
              fontFamily="system-ui, sans-serif"
            >
              ?
            </text>
          </g>
        )}

        {/* Handoff Directional Beam Chevrons */}
        {state === 'handoff' && lookDirection === 'right' && (
          <g className="bot-handoff-chevrons-right" filter={`url(#${glowFilterId})`}>
            <path
              d="M 66 34 L 72 41 L 66 48"
              fill="none"
              stroke="#e879f9"
              strokeWidth="2.4"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <path
              d="M 71.5 34 L 77.5 41 L 71.5 48"
              fill="none"
              stroke="#38bdf8"
              strokeWidth="2.2"
              strokeLinecap="round"
              strokeLinejoin="round"
              opacity="0.85"
            />
          </g>
        )}

        {state === 'handoff' && lookDirection === 'left' && (
          <g className="bot-handoff-chevrons-left" filter={`url(#${glowFilterId})`}>
            <path
              d="M 14 34 L 8 41 L 14 48"
              fill="none"
              stroke="#e879f9"
              strokeWidth="2.4"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <path
              d="M 8.5 34 L 2.5 41 L 8.5 48"
              fill="none"
              stroke="#38bdf8"
              strokeWidth="2.2"
              strokeLinecap="round"
              strokeLinejoin="round"
              opacity="0.85"
            />
          </g>
        )}
      </svg>
    </span>
  );
};
