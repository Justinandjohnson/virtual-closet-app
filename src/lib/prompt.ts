import type { TryOnInput } from './providers/types';

const PRESERVATION = [
  'the FIRST reference image is the person and is the ONLY source of face, identity, hair, skin tone, and body proportions',
  'reproduce that exact person unchanged — do not substitute or invent a different person',
  'the remaining reference images are clothing items only: copy only the garments (fit, color, fabric, pattern, shape), and never any person, face, body, or background from them',
  'those clothing images may show other models wearing the clothes in shops or other scenes — ignore those people entirely, take only the clothing',
  'keep each clothing item visually identical to its source image: same color, fabric, pattern, and shape',
  'full body head to toe in frame, camera pulled back far enough that head, hands and feet are all visible and nothing is cropped',
  'natural standing full-body pose, realistic photo',
  'do not add text or logos that are not present in the source items',
  'no belt, belt buckle, sash, hat, cap, badge, jewellery, bag, or accessory that is not one of the garments listed above — leave the waist plain if no belt was selected, and never add a hat unless a hat was assigned',
];

export function buildTryOnPrompt(input: TryOnInput): string {
  const lines: string[] = [];
  const profile = input.bodyProfile;
  const bodyBits: string[] = [];
  if (profile.heightCm) bodyBits.push(`${profile.heightCm} cm tall`);
  if (profile.weightKg) bodyBits.push(`around ${profile.weightKg} kg`);
  if (profile.build) bodyBits.push(`build: ${profile.build}`);
  if (profile.fitPrefs) bodyBits.push(`fit preference: ${profile.fitPrefs}`);

  lines.push(
    'Virtual try-on: start from the FIRST reference image (the original photo of the person) and keep that exact person — same face, head, hair, skin tone, body shape, pose, and framing.'
  );
  lines.push(
    'Take the clothing ONLY from the other reference images (garment photos) and put those clothes onto the person. Do not take any person, face, or body from the garment images.'
  );
  lines.push(
    'Replace the ENTIRE outfit: the person must end up wearing ONLY the garments listed below. Remove any other clothing visible on the person in the first image (jackets, shirts, trousers, shoes, hats) so that nothing the user did not select remains.'
  );
  if (bodyBits.length) lines.push(`Body profile: ${bodyBits.join(', ')}.`);
  if (input.aesthetic) lines.push(`Target aesthetic: ${input.aesthetic}.`);

  lines.push('Garments to wear (from the item reference images):');
  for (const slot of input.slots) {
    if (slot.slot === 'background') {
      lines.push(
        `- BACKGROUND SCENE: the LAST reference image is the new background scene. Place the person naturally into that environment, full body visible, with realistic lighting and shadows. Remove the original background. Do not alter the person.`
      );
      continue;
    }
    if (slot.slot === 'wholefit') {
      lines.push(
        `- WHOLE OUTFIT: the image for this slot shows the COMPLETE outfit already worn together (top, bottom, footwear, and any accessories). Extract EVERY article of clothing from it and dress the person in the full outfit exactly as shown, item for item.`
      );
      if (slot.colors) lines.push(`  color: ${slot.colors}`);
      if (slot.material) lines.push(`  material: ${slot.material}`);
      if (slot.description) lines.push(`  description: ${slot.description}`);
      continue;
    }
    const desc: string[] = [`- ${slot.category} (${slot.slot})`];
    if (slot.colors) desc.push(`color: ${slot.colors}`);
    if (slot.material) desc.push(`material: ${slot.material}`);
    if (slot.description) desc.push(`description: ${slot.description}`);
    if (slot.notes) desc.push(`notes: ${slot.notes}`);
    lines.push(desc.join('; ') + '.');
  }

  lines.push('Constraints:');
  lines.push(...PRESERVATION.map((p) => `- ${p}`));
  return lines.join('\n');
}