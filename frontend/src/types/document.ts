export interface DocumentRecord {
  id: string;
  path: string;
  title: string;
  content?: string;
  owner_user_id?: string;
  owner_team_id?: string;
  is_bundle: boolean;
  number_headers?: boolean;
  created_at: string;
  updated_at: string;
  updated_referencing_docs?: string[];
}

export interface WorkspaceNode {
  name: string;
  path: string;
  is_directory: boolean;
  is_bundle: boolean;
  size_bytes?: number;
  id?: string;
  title?: string;
  owner_user_id?: string;
  updated_at?: string;
  children?: WorkspaceNode[];
  checkout?: {
    is_checked_out: boolean;
    user_id?: string;
    username?: string;
    display_name?: string;
    checked_out_at?: string;
    is_checked_out_by_me?: boolean;
  };
}

export interface TrashNode {
  id: string;
  path: string;
  name: string;
  size_bytes: number;
  is_directory: boolean;
  is_bundle: boolean;
  deleted_at: string;
}

export interface SearchResult {
  id: string;
  path: string;
  title: string;
  snippet: string;
  match_type?: 'title' | 'path' | 'content' | string;
  updated_at: string;
  is_bundle?: boolean;
}

export interface BreadcrumbItem {
  label: string;
  path?: string;
  isCurrent?: boolean;
}

export interface DocumentAsset {
  name: string;
  relative_path: string;
  bundle_relative_path: string;
  size_bytes: number;
  is_image: boolean;
  last_modified: string;
  url: string;
}

export interface DirectoryDashboardItem {
  name: string;
  path: string;
  is_directory: boolean;
  is_bundle: boolean;
  type: 'directory' | 'bundle' | 'document' | 'file';
  size_bytes?: number;
  id?: string;
  title?: string;
  owner_user_id?: string;
  owner_name?: string;
  updated_at?: string;
  comments_count: number;
  suggestions_count: number;
  open_tasks_count: number;
  checkout?: {
    is_checked_out: boolean;
    user_id?: string;
    username?: string;
    display_name?: string;
    checked_out_at?: string;
    is_checked_out_by_me?: boolean;
  };
}

export interface DirectoryDashboard {
  path: string;
  items: DirectoryDashboardItem[];
}

export interface PrincipalInfo {
  id: string;
  name: string;
  display_name: string;
  is_team: boolean;
}

export interface ExplicitGrant {
  id: number;
  grantee_type: 'USER' | 'TEAM' | 'EVERYONE';
  grantee_id?: string;
  grantee_name: string;
  access_level: 'READ' | 'COMMENT' | 'EDIT' | 'ADMIN';
  is_inheritable?: boolean;
}

export interface InheritedGrant {
  id: number;
  grantee_type: 'USER' | 'TEAM' | 'EVERYONE';
  grantee_id?: string;
  grantee_name: string;
  access_level: 'READ' | 'COMMENT' | 'EDIT' | 'ADMIN';
  inherited_from: string;
}

export interface NodePermissions {
  target_type: 'DOCUMENT' | 'DIRECTORY';
  target_id: string;
  target_path: string;
  effective_permission: 'read' | 'comment' | 'edit' | 'admin' | 'none';
  can_manage: boolean;
  owner: PrincipalInfo;
  explicit_grants: ExplicitGrant[];
  inherited_grants: InheritedGrant[];
}

export interface TestRuleMatch {
  source: string;
  level: string;
  grantee_type?: string;
  grantee_id?: string;
  grantee_name?: string;
  inherited_from?: string;
  is_inheritable?: boolean;
  description: string;
}

export interface TestPermissionResult {
  target_type: 'DOCUMENT' | 'DIRECTORY';
  target_id: string;
  target_path: string;
  subject_type: 'USER' | 'TEAM';
  subject_id: string;
  subject_name: string;
  effective_level: string;
  is_admin: boolean;
  is_owner: boolean;
  effective_teams: string[];
  matched_rules: TestRuleMatch[];
}

export interface AssignablePrincipals {
  users: Array<{ id: string; username: string; display_name: string }>;
  teams: Array<{ id: string; name: string; description: string }>;
}
