import { BadRequestException } from '@nestjs/common';
import { checkDesign, type CheckedDesign, type DesignCheckRules } from './design-check';

/**
 * A design is turned on, or changed while it is on, only when nothing in it looks like one document's data. `before` is
 * the design as it was: one already on and failing (from before the check existed) may still be saved step by step, since
 * printing leaves it out until it passes. Called inside the transaction, so a refusal undoes the save.
 */
export function assertPrintable(design: CheckedDesign, rules: DesignCheckRules, before?: CheckedDesign & { isActive: boolean }) {
  const issues = checkDesign(design, rules);
  if (!issues.length || (before?.isActive && checkDesign(before, rules).length)) return;
  const first = issues[0];
  throw new BadRequestException(
    `لا يمكن تفعيل التصميم: ${issues.length === 1 ? 'موضع واحد غير مربوط' : `${issues.length} مواضع غير مربوطة`}. «${first.layer}»${first.text ? ` (${first.text})` : ''}: ${first.message}`,
  );
}
