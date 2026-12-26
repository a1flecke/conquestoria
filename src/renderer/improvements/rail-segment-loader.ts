import { createStaticImageSlot } from '@/renderer/static-image-slot';
import { getRailSegmentSvg } from './rail-segment-marker';

const slot = createStaticImageSlot(getRailSegmentSvg());

export const preloadRailSegment = slot.preload;

export const getRailSegmentImage = slot.get;
