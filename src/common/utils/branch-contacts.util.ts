import { PrismaService } from '../services/prisma.service';

/** The branches with a phone, oldest first, for the footer of the printed forms (اسم الفرع ورقمه). */
export async function branchContacts(prisma: PrismaService) {
  const branches = await prisma.branch.findMany({ where: { isActive: true, phone: { not: null } }, orderBy: { createdAt: 'asc' }, select: { name: true, phone: true } });
  return branches.filter((branch) => branch.phone?.trim()).map((branch) => ({ name: branch.name, phone: branch.phone!.trim() }));
}
