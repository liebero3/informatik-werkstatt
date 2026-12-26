import { describe, expect, it } from "vitest";
import { mapLtiRolesToCourseRole } from "./lti-shared.js";

type Expected = "teacher" | "tutor" | "student";

/**
 * Context roles and sub-roles of LTI 1.3 (appendix A.2.3) and LTI 1.1 (appendix A.2.3). The empty
 * entry stands for the principal role alone.
 */
const SHARED: Readonly<Record<string, Readonly<Record<string, Expected>>>> = {
  Administrator: {
    "": "teacher",
    Administrator: "teacher",
    Developer: "student",
    ExternalDeveloper: "student",
    ExternalSupport: "student",
    ExternalSystemAdministrator: "student",
    Support: "student",
    SystemAdministrator: "student",
  },
  ContentDeveloper: {
    "": "tutor",
    ContentDeveloper: "tutor",
    ContentExpert: "tutor",
    ExternalContentExpert: "tutor",
    Librarian: "tutor",
  },
  Instructor: {
    "": "teacher",
    ExternalInstructor: "teacher",
    GuestInstructor: "teacher",
    Lecturer: "teacher",
    PrimaryInstructor: "teacher",
  },
  Learner: {
    "": "student",
    ExternalLearner: "student",
    GuestLearner: "student",
    Instructor: "student",
    Learner: "student",
    NonCreditLearner: "student",
  },
  Manager: {
    "": "student",
    AreaManager: "student",
    CourseCoordinator: "student",
    ExternalObserver: "student",
    Observer: "student",
  },
  Member: { "": "student", Member: "student" },
  Mentor: {
    "": "tutor",
    Advisor: "student",
    Auditor: "student",
    ExternalAdvisor: "student",
    ExternalAuditor: "student",
    ExternalLearningFacilitator: "tutor",
    ExternalMentor: "tutor",
    ExternalReviewer: "student",
    ExternalTutor: "tutor",
    LearningFacilitator: "tutor",
    Mentor: "tutor",
    Reviewer: "student",
    Tutor: "tutor",
  },
};

const ASSISTANTS = [
  "Grader",
  "TeachingAssistant",
  "TeachingAssistantGroup",
  "TeachingAssistantOffering",
  "TeachingAssistantSection",
  "TeachingAssistantSectionAssociation",
  "TeachingAssistantTemplate",
];

const LTI13_ONLY: typeof SHARED = {
  Instructor: {
    SecondaryInstructor: "teacher",
    ...Object.fromEntries(ASSISTANTS.map((name) => [name, "tutor" as const])),
  },
  Manager: { Manager: "student" },
  Officer: {
    "": "student",
    Chair: "student",
    Communications: "student",
    Secretary: "student",
    Treasurer: "student",
    "Vice-Chair": "student",
  },
};

const LTI11_ONLY: typeof SHARED = {
  TeachingAssistant: {
    "": "tutor",
    ...Object.fromEntries(ASSISTANTS.map((name) => [name, "tutor" as const])),
  },
};

const MEMBERSHIP = "http://purl.imsglobal.org/vocab/lis/v2/membership";
const URN = "urn:lti:role:ims/lis";

const rows = (tables: ReadonlyArray<typeof SHARED>) =>
  tables.flatMap((table) =>
    Object.entries(table).flatMap(([principal, subs]) =>
      Object.entries(subs).map(([sub, role]) => ({ principal, sub, role })),
    ),
  );

const lti13 = rows([SHARED, LTI13_ONLY]).map(({ principal, sub, role }) => ({
  uri: sub === "" ? `${MEMBERSHIP}#${principal}` : `${MEMBERSHIP}/${principal}#${sub}`,
  principalUri: `${MEMBERSHIP}#${principal}`,
  role,
}));
const lti11 = rows([SHARED, LTI11_ONLY]).map(({ principal, sub, role }) => ({
  handle: sub === "" ? principal : `${principal}/${sub}`,
  role,
}));

/** Roles that describe a person in the school or the whole LMS, but not in the course. */
const OUTSIDE_THE_COURSE = [
  "http://purl.imsglobal.org/vocab/lis/v2/institution/person#Administrator",
  "http://purl.imsglobal.org/vocab/lis/v2/institution/person#Faculty",
  "http://purl.imsglobal.org/vocab/lis/v2/institution/person#Instructor",
  "http://purl.imsglobal.org/vocab/lis/v2/institution/person#Mentor",
  "http://purl.imsglobal.org/vocab/lis/v2/system/person#Administrator",
  "http://purl.imsglobal.org/vocab/lis/v2/system/person#SysAdmin",
  "http://purl.imsglobal.org/vocab/lis/v2/person#Instructor",
  "http://purl.imsglobal.org/vocab/lis/v2/person#Administrator",
  "http://purl.imsglobal.org/vocab/lti/system/person#TestUser",
  "urn:lti:instrole:ims/lis/Administrator",
  "urn:lti:instrole:ims/lis/Instructor",
  "urn:lti:instrole:ims/lis/Mentor",
  "urn:lti:sysrole:ims/lis/Administrator",
  "urn:lti:sysrole:ims/lis/SysAdmin",
  "https://lms.example.org/roles#Instructor",
  "urn:example:Administrator",
];

describe("mapLtiRolesToCourseRole", () => {
  it.each(lti13)("LTI 1.3 $uri -> $role", ({ uri, principalUri, role }) => {
    expect(mapLtiRolesToCourseRole([uri])).toBe(role);
    // Platforms should send the principal role along; the sub-role says what is meant.
    expect(mapLtiRolesToCourseRole([principalUri, uri])).toBe(role);
    expect(mapLtiRolesToCourseRole([uri, principalUri])).toBe(role);
  });

  it.each(lti11)("LTI 1.1 $handle -> $role", ({ handle, role }) => {
    expect(mapLtiRolesToCourseRole([handle])).toBe(role);
    expect(mapLtiRolesToCourseRole([` ${handle.toLowerCase()} `])).toBe(role);
    expect(mapLtiRolesToCourseRole([`${URN}/${handle}`])).toBe(role);
  });

  it.each(OUTSIDE_THE_COURSE)("does not count %s", (role) => {
    expect(mapLtiRolesToCourseRole([role])).toBeNull();
    for (const learner of [`${MEMBERSHIP}#Learner`, "Learner", `${URN}/Learner`]) {
      expect(mapLtiRolesToCourseRole([role, learner])).toBe("student");
    }
    expect(mapLtiRolesToCourseRole([`${MEMBERSHIP}#Instructor`, role])).toBe("teacher");
  });

  it("says nothing without any course role and takes the strongest of several", () => {
    expect(mapLtiRolesToCourseRole([])).toBeNull();
    expect(mapLtiRolesToCourseRole(["", " "])).toBeNull();
    expect(mapLtiRolesToCourseRole(["Learner", "Mentor"])).toBe("tutor");
    expect(mapLtiRolesToCourseRole(["Learner", "Instructor"])).toBe("teacher");
    const assistant = `${MEMBERSHIP}/Instructor#TeachingAssistant`;
    expect(mapLtiRolesToCourseRole([assistant, `${MEMBERSHIP}/Instructor#Lecturer`])).toBe("teacher");
    expect(mapLtiRolesToCourseRole([assistant, `${MEMBERSHIP}#Administrator`])).toBe("teacher");
  });

  it.each([
    `${MEMBERSHIP}/Instructor#Unknown`,
    `${MEMBERSHIP}#Unknown`,
    `${MEMBERSHIP}#Instructor#TeachingAssistant`,
    `${MEMBERSHIP}#Instructor#Lecturer`,
    `${MEMBERSHIP}#Instructor/Lecturer`,
    `${MEMBERSHIP}/Instructor`,
    `${MEMBERSHIP}/Instructor/Lecturer`,
    `${MEMBERSHIP}/Instructor#Lecturer#Lecturer`,
    "Instructor/Unknown",
    "constructor",
    "Instructor/constructor",
  ])("ignores %s, which the vocabulary does not contain", (role) => {
    expect(mapLtiRolesToCourseRole([role])).toBeNull();
  });
});
