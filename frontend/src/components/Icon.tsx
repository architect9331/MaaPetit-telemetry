import {
  Activity,
  Add,
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  Box,
  Bug,
  ChartBar,
  ChartLine,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Code,
  Compass,
  Copy,
  Database,
  Download,
  Eye,
  EyeOff,
  File,
  Filter,
  Folder,
  Github,
  Inbox,
  Key,
  Layers,
  Lock,
  Logout,
  Menu,
  Minus,
  Moon,
  Pen,
  Redo,
  Refresh,
  Search,
  SearchZoomIn,
  SearchZoomOut,
  Shapes,
  Shield,
  ShieldCheck,
  Sliders,
  Sun,
  Trash,
  Undo,
  Unlock,
  User,
  X,
} from 'reicon-react';
import type { IconComponent } from 'reicon-react';

const ICON_MAP = {
  activity: Activity,
  add: Add,
  alert: AlertCircle,
  arrowLeft: ArrowLeft,
  arrowRight: ArrowRight,
  arrowUpRight: ArrowUpRight,
  box: Box,
  bug: Bug,
  chartBar: ChartBar,
  chartLine: ChartLine,
  check: Check,
  chevronDown: ChevronDown,
  chevronLeft: ChevronLeft,
  chevronRight: ChevronRight,
  code: Code,
  compass: Compass,
  copy: Copy,
  database: Database,
  download: Download,
  eye: Eye,
  eyeOff: EyeOff,
  file: File,
  filter: Filter,
  folder: Folder,
  github: Github,
  inbox: Inbox,
  key: Key,
  layers: Layers,
  lock: Lock,
  logout: Logout,
  menu: Menu,
  minus: Minus,
  moon: Moon,
  pen: Pen,
  redo: Redo,
  refresh: Refresh,
  search: Search,
  shapes: Shapes,
  shield: Shield,
  shieldCheck: ShieldCheck,
  sliders: Sliders,
  sun: Sun,
  trash: Trash,
  undo: Undo,
  unlock: Unlock,
  user: User,
  x: X,
  zoomIn: SearchZoomIn,
  zoomOut: SearchZoomOut,
} satisfies Record<string, IconComponent>;

export type IconName = keyof typeof ICON_MAP;

export function AppIcon({
  name,
  className = '',
  color = 'currentColor',
}: {
  name: IconName;
  className?: string;
  color?: string;
}) {
  const Cmp = ICON_MAP[name];
  return (
    <span
      className={`inline-flex items-center justify-center w-6 h-6 shrink-0 bg-transparent ${className}`}
      aria-hidden="true"
    >
      <Cmp size={18} strokeWidth={1.5} weight="Outline" color={color} />
    </span>
  );
}
