export type UserRole = "buyer" | "seller" | "admin";

export interface AuthenticatedUser {
  id: string;
  name: string;
  email: string;
  role: UserRole;
}

export const isUserRole = (role: unknown): role is UserRole => {
  return (
    role === "buyer" ||
    role === "seller" ||
    role === "admin"
  );
};