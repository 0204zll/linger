import { defineMessages } from "@/i18n/messages";

/**
 * Display labels for fixed English Personal Wiki entity markers (headings,
 * Basic Info template keys, and Project Direction metadata). Stored Markdown
 * keeps the English markers so generators and readers stay language-agnostic.
 */
export const knowledgeReadingMessages = defineMessages("knowledgeReading", {
  // Entity H2 section headings
  sectionBasicInfo: "Basic Info",
  sectionProjectSummary: "Project Summary",
  sectionProjectDirections: "Project Directions",
  sectionRelationshipContext: "Relationship Context",
  sectionCollaborationStyle: "Collaboration Style",
  sectionNeedsAndInterests: "Needs And Interests",
  sectionNeedsAndConstraints: "Needs And Constraints",
  sectionOverview: "Overview",
  sectionCurrentUnderstanding: "Current Understanding",
  sectionRelated: "Related",
  sectionOpenItems: "Open Items",
  sectionClosedItems: "Closed Items",
  sectionInteractionHistory: "Interaction History",

  // Basic Info attribute labels
  fieldOrganization: "Organization",
  fieldRole: "Role",
  fieldAliases: "Aliases",
  fieldEmail: "Email",
  fieldWorkEmail: "Work Email",
  fieldPhone: "Phone",
  fieldMobile: "Mobile",
  fieldOffice: "Office",
  fieldAddress: "Address",
  fieldCompany: "Company",
  fieldDepartment: "Department",
  fieldLocation: "Location",
  fieldRelationshipType: "Relationship Type",
  fieldBackground: "Background",
  fieldLifecycle: "Lifecycle",
  fieldCurrentPhase: "Current Phase",
  fieldRelationshipHealth: "Relationship Health",

  // Inline metadata prefixes
  metaOwner: "Owner:",
  metaOutcome: "Outcome:",
  metaCurrentGoal: "Current goal:",

  // Accessible switcher label
  itemsTabListLabel: "Open and closed items",
});
