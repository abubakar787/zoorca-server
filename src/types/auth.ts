export type UserRole = "buyer" | "seller" | "admin";

export type SellerStatus = "pending" | "approved" | "rejected";

export const isSellerStatus = (value: unknown): value is SellerStatus =>
  value === "pending" || value === "approved" || value === "rejected";

export interface AuthenticatedUser {
  id: string;
  name: string;
  email: string;
  role: UserRole;
  sellerStatus: SellerStatus | null;
  sellerSuspended: boolean;
}

export const isUserRole = (role: unknown): role is UserRole => {
  return (
    role === "buyer" ||
    role === "seller" ||
    role === "admin"
  );
};